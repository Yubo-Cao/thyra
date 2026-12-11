using System.Diagnostics;
using System.Runtime.InteropServices;
using Thyra.Core.Protocol;

namespace Thyra.App.Services;

/// <summary>
/// Records the default microphone through winmm as 16 kHz mono PCM16, the only audio
/// <c>/api/voice/transcribe</c> accepts. Audio arrives in 50 ms buffers on a capture thread;
/// <see cref="AudioLevelChanged"/> and <see cref="MaxDurationReached"/> run there too.
/// </summary>
public sealed partial class VoiceRecorderService : IDisposable
{
    private const int SampleRate = VoiceWav.SampleRate;
    private const int BufferMilliseconds = 50;
    private const int BufferBytes = SampleRate * 2 * BufferMilliseconds / 1000;
    // 400 ms queued with the driver absorbs a capture thread that is briefly descheduled.
    private const int BufferCount = 8;
    private const int MaxPcmBytes = VoiceWav.MaxBytes - VoiceWav.HeaderBytes;

    private const uint WaveMapper = unchecked((uint)-1);
    private const uint CallbackEvent = 0x0005_0000;
    private const ushort WaveFormatPcm = 1;
    private const uint WhdrDone = 0x1;
    private const uint WhdrPrepared = 0x2;
    private const uint MmsyserrBadDeviceId = 2;
    private const uint MmsyserrAllocated = 4;
    private const uint MmsyserrNoDriver = 6;
    private const uint MmsyserrNoMem = 7;
    private const uint WaverrBadFormat = 32;

    private readonly object _gate = new();
    private readonly object _audioGate = new();
    private nint _device;
    private unsafe WaveHeader* _headers;
    private unsafe byte* _buffers;
    private AutoResetEvent? _ready;
    private Thread? _thread;
    private MemoryStream? _pcm;
    private volatile bool _stopping;
    private volatile bool _recording;
    private int _next;
    private bool _maxReached;
    private bool _disposed;

    public bool IsRecording => _recording;

    /// <summary>Recorded audio so far.</summary>
    public TimeSpan Duration
    {
        get
        {
            lock (_audioGate)
                return TimeSpan.FromSeconds((_pcm?.Length ?? 0) / (double)(SampleRate * 2));
        }
    }

    /// <summary>Loudness of the latest 50 ms buffer, 0 (silence, -60 dBFS) to 1 (full scale).</summary>
    public event Action<double>? AudioLevelChanged;

    /// <summary>The recording reached the server's limit; later audio is dropped until it stops.</summary>
    public event Action? MaxDurationReached;

    /// <exception cref="InvalidOperationException">No microphone, or Windows refused to open it.</exception>
    public unsafe void Start()
    {
        lock (_gate)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            if (_recording)
                throw new InvalidOperationException("Voice recording is already running.");
            if (waveInGetNumDevs() == 0)
                throw new InvalidOperationException("No microphone was found. Connect a microphone and try again.");

            var format = new WaveFormatEx
            {
                FormatTag = WaveFormatPcm,
                Channels = 1,
                SamplesPerSec = SampleRate,
                AvgBytesPerSec = SampleRate * 2,
                BlockAlign = 2,
                BitsPerSample = 16,
            };
            _ready = new AutoResetEvent(false);
            var opened = waveInOpen(out var device, WaveMapper, &format, _ready.SafeWaitHandle.DangerousGetHandle(), 0,
                CallbackEvent);
            if (opened != 0)
            {
                _ready.Dispose();
                _ready = null;
                throw OpenFailure(opened);
            }

            _device = device;
            try
            {
                _headers = (WaveHeader*)NativeMemory.AllocZeroed((nuint)(sizeof(WaveHeader) * BufferCount));
                _buffers = (byte*)NativeMemory.AllocZeroed(BufferBytes * BufferCount);
                for (var index = 0; index < BufferCount; index++)
                {
                    var header = &_headers[index];
                    header->Data = _buffers + index * BufferBytes;
                    header->BufferLength = BufferBytes;
                    Check(waveInPrepareHeader(_device, header, (uint)sizeof(WaveHeader)), "prepare the microphone");
                    Check(waveInAddBuffer(_device, header, (uint)sizeof(WaveHeader)), "queue microphone audio");
                }

                lock (_audioGate)
                    _pcm = new MemoryStream(SampleRate * 2 * 10);
                _next = 0;
                _maxReached = false;
                _stopping = false;
                _thread = new Thread(CaptureLoop)
                {
                    IsBackground = true,
                    Name = "Thyra voice capture",
                    Priority = ThreadPriority.AboveNormal,
                };
                Check(waveInStart(_device), "start the microphone");
                _thread.Start();
                _recording = true;
            }
            catch
            {
                _stopping = true;
                ReleaseDevice();
                TakeAudio();
                throw;
            }
        }
    }

    /// <summary>Stops recording and returns the audio as a canonical 16 kHz mono PCM16 WAV.</summary>
    public byte[] StopAndBuildWav()
    {
        byte[] pcm;
        lock (_gate)
        {
            if (!_recording)
                throw new InvalidOperationException("Voice recording is not running.");
            StopCapture(keepAudio: true);
            pcm = TakeAudio();
        }
        Publish(AudioLevelChanged, 0);
        return EncodePcm16MonoWav(pcm);
    }

    /// <summary>Stops recording and discards the audio.</summary>
    public void Cancel()
    {
        lock (_gate)
        {
            if (!_recording)
                return;
            StopCapture(keepAudio: false);
            TakeAudio();
        }
        Publish(AudioLevelChanged, 0);
    }

    public void Dispose()
    {
        lock (_gate)
        {
            if (_disposed)
                return;
            if (_recording)
                StopCapture(keepAudio: false);
            TakeAudio();
            _disposed = true;
        }
    }

    internal static byte[] EncodePcm16MonoWav(ReadOnlySpan<byte> pcmBytes, int sampleRate = SampleRate) =>
        VoiceWav.EncodePcm16Mono(pcmBytes, sampleRate);

    private byte[] TakeAudio()
    {
        lock (_audioGate)
        {
            var audio = _pcm?.ToArray() ?? [];
            _pcm = null;
            return audio;
        }
    }

    private void StopCapture(bool keepAudio)
    {
        if (Thread.CurrentThread == _thread)
            throw new InvalidOperationException(
                "Stop voice recording from the UI thread, not from an AudioLevelChanged or MaxDurationReached handler.");
        _stopping = true;
        _ready!.Set();
        _thread!.Join();
        // Returns every queued buffer, the partly filled one included, marked done.
        _ = waveInReset(_device);
        if (keepAudio)
            Harvest(requeue: false);
        ReleaseDevice();
        _recording = false;
    }

    private void CaptureLoop()
    {
        try
        {
            while (!_stopping)
            {
                _ready!.WaitOne(100);
                if (!_stopping)
                    Harvest(requeue: true);
            }
        }
        catch (Exception ex)
        {
            Debug.WriteLine($"Voice capture stopped: {ex.Message}");
        }
    }

    // Buffers complete in the order they were queued.
    private unsafe void Harvest(bool requeue)
    {
        for (var visited = 0; visited < BufferCount; visited++)
        {
            var header = &_headers[_next];
            if ((Volatile.Read(ref header->Flags) & WhdrDone) == 0)
                return;

            Collect(new ReadOnlySpan<byte>(header->Data, (int)Math.Min(header->BytesRecorded, BufferBytes)));
            header->BytesRecorded = 0;
            header->Flags &= ~WhdrDone;
            if (requeue && !_stopping)
            {
                var queued = waveInAddBuffer(_device, header, (uint)sizeof(WaveHeader));
                if (queued != 0)
                    Debug.WriteLine($"waveInAddBuffer failed: {queued}");
            }
            _next = (_next + 1) % BufferCount;
        }
    }

    private void Collect(ReadOnlySpan<byte> audio)
    {
        if (audio.IsEmpty)
            return;

        var reachedLimit = false;
        lock (_audioGate)
        {
            if (_pcm is null)
                return;
            var room = (int)Math.Max(0, MaxPcmBytes - _pcm.Length);
            if (audio.Length > room)
            {
                audio = audio[..(room & ~1)];
                reachedLimit = !_maxReached;
                _maxReached = true;
            }
            _pcm.Write(audio);
        }

        Publish(AudioLevelChanged, Level(audio));
        if (reachedLimit)
        {
            foreach (Action handler in MaxDurationReached?.GetInvocationList() ?? [])
            {
                try
                {
                    handler();
                }
                catch (Exception ex)
                {
                    Debug.WriteLine(ex.Message);
                }
            }
        }
    }

    private static double Level(ReadOnlySpan<byte> pcm)
    {
        var samples = MemoryMarshal.Cast<byte, short>(pcm[..(pcm.Length & ~1)]);
        if (samples.IsEmpty)
            return 0;
        double sum = 0;
        foreach (var sample in samples)
            sum += (double)sample * sample;
        var rms = Math.Sqrt(sum / samples.Length) / 32768.0;
        return rms <= 0 ? 0 : Math.Clamp(1 + 20 * Math.Log10(rms) / 60, 0, 1);
    }

    private unsafe void ReleaseDevice()
    {
        if (_device != 0)
        {
            _ = waveInReset(_device);
            if (_headers is not null)
                for (var index = 0; index < BufferCount; index++)
                    if ((_headers[index].Flags & WhdrPrepared) != 0)
                        _ = waveInUnprepareHeader(_device, &_headers[index], (uint)sizeof(WaveHeader));
            _ = waveInClose(_device);
            _device = 0;
        }
        if (_headers is not null)
        {
            NativeMemory.Free(_headers);
            _headers = null;
        }
        if (_buffers is not null)
        {
            NativeMemory.Free(_buffers);
            _buffers = null;
        }
        _ready?.Dispose();
        _ready = null;
        _thread = null;
    }

    private static void Publish(Action<double>? handlers, double level)
    {
        if (handlers is null)
            return;
        foreach (Action<double> handler in handlers.GetInvocationList())
        {
            try
            {
                handler(level);
            }
            catch (Exception ex)
            {
                Debug.WriteLine(ex.Message);
            }
        }
    }

    private static void Check(uint result, string action)
    {
        if (result != 0)
            throw new InvalidOperationException($"Thyra could not {action} (winmm error {result}).");
    }

    private static InvalidOperationException OpenFailure(uint result) => new(result switch
    {
        MmsyserrAllocated => "The microphone is in use by another app, or Windows is blocking access to it. "
            + "Check Settings > Privacy & security > Microphone and allow desktop apps to use it.",
        MmsyserrBadDeviceId or MmsyserrNoDriver => "No usable microphone was found. Connect a microphone, "
            + "and check Settings > Privacy & security > Microphone allows desktop apps to use it.",
        MmsyserrNoMem => "Windows ran out of memory opening the microphone.",
        WaverrBadFormat => "The microphone cannot record 16 kHz mono audio.",
        _ => $"Thyra could not open the microphone (winmm error {result}). "
            + "Check Settings > Privacy & security > Microphone allows desktop apps to use it.",
    });

    [StructLayout(LayoutKind.Sequential, Pack = 1)]
    private struct WaveFormatEx
    {
        public ushort FormatTag;
        public ushort Channels;
        public uint SamplesPerSec;
        public uint AvgBytesPerSec;
        public ushort BlockAlign;
        public ushort BitsPerSample;
        public ushort Size;
    }

    [StructLayout(LayoutKind.Sequential)]
    private unsafe struct WaveHeader
    {
        public byte* Data;
        public uint BufferLength;
        public uint BytesRecorded;
        public nuint User;
        public uint Flags;
        public uint Loops;
        public WaveHeader* Next;
        public nuint Reserved;
    }

    [DllImport("winmm.dll", ExactSpelling = true)]
    private static extern uint waveInGetNumDevs();
    [DllImport("winmm.dll", ExactSpelling = true)]
    private static extern unsafe uint waveInOpen(
        out nint device, uint deviceId, WaveFormatEx* format, nint callback, nint instance, uint flags);
    [DllImport("winmm.dll", ExactSpelling = true)]
    private static extern unsafe uint waveInPrepareHeader(nint device, WaveHeader* header, uint size);
    [DllImport("winmm.dll", ExactSpelling = true)]
    private static extern unsafe uint waveInUnprepareHeader(nint device, WaveHeader* header, uint size);
    [DllImport("winmm.dll", ExactSpelling = true)]
    private static extern unsafe uint waveInAddBuffer(nint device, WaveHeader* header, uint size);
    [DllImport("winmm.dll", ExactSpelling = true)]
    private static extern uint waveInStart(nint device);
    [DllImport("winmm.dll", ExactSpelling = true)]
    private static extern uint waveInReset(nint device);
    [DllImport("winmm.dll", ExactSpelling = true)]
    private static extern uint waveInClose(nint device);
}
