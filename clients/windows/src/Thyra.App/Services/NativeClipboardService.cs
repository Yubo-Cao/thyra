using Windows.ApplicationModel.DataTransfer;
using Windows.Graphics.Imaging;
using Windows.Storage.Streams;

namespace Thyra.App.Services;

// Call from the STA that owns the WebView. Clipboard image streams can be BMP, JPEG or PNG.
internal static class NativeClipboardService
{
    private const int MaxImageBytes = 20 * 1024 * 1024;
    private const uint MaxImagePixels = 20_000_000;
    private static ReadOnlySpan<byte> PngSignature => [137, 80, 78, 71, 13, 10, 26, 10];

    public static async Task<string> ReadTextAsync()
    {
        var data = Clipboard.GetContent();
        return data.Contains(StandardDataFormats.Text) ? await data.GetTextAsync() : "";
    }

    public static void WriteText(string text)
    {
        var data = new DataPackage();
        data.SetText(text);
        Clipboard.SetContent(data);
        Clipboard.Flush();
    }

    public static async Task<string?> ReadImageAsync()
    {
        var data = Clipboard.GetContent();
        if (!data.Contains(StandardDataFormats.Bitmap))
            return null;

        var reference = await data.GetBitmapAsync();
        using var input = await reference.OpenReadAsync();
        if (input.Size > MaxImageBytes)
            throw new InvalidDataException("The clipboard image is too large.");
        var decoder = await BitmapDecoder.CreateAsync(input);
        CheckDimensions(decoder);
        using var bitmap = await decoder.GetSoftwareBitmapAsync(BitmapPixelFormat.Bgra8, BitmapAlphaMode.Premultiplied);
        using var output = new InMemoryRandomAccessStream();
        var encoder = await BitmapEncoder.CreateAsync(BitmapEncoder.PngEncoderId, output);
        encoder.SetSoftwareBitmap(bitmap);
        await encoder.FlushAsync();

        if (output.Size > MaxImageBytes)
            throw new InvalidDataException("The clipboard image is too large.");
        using var reader = new DataReader(output.GetInputStreamAt(0));
        var bytes = new byte[checked((int)output.Size)];
        await reader.LoadAsync((uint)bytes.Length);
        reader.ReadBytes(bytes);
        return Convert.ToBase64String(bytes);
    }

    public static async Task WriteImageAsync(string base64, Func<bool> canWrite)
    {
        const string prefix = "data:image/png;base64,";
        if (base64.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
            base64 = base64[prefix.Length..];
        if (base64.Length > ((MaxImageBytes + 2) / 3) * 4)
            throw new InvalidDataException("The clipboard image is too large.");

        byte[] bytes = Convert.FromBase64String(base64);
        if (bytes.Length > MaxImageBytes || !bytes.AsSpan().StartsWith(PngSignature))
            throw new InvalidDataException("The clipboard requires a PNG image within the size limit.");

        using var stream = new InMemoryRandomAccessStream();
        using (var writer = new DataWriter(stream))
        {
            writer.WriteBytes(bytes);
            await writer.StoreAsync();
            writer.DetachStream();
        }
        stream.Seek(0);
        CheckDimensions(await BitmapDecoder.CreateAsync(stream));
        stream.Seek(0);

        var data = new DataPackage();
        data.SetBitmap(RandomAccessStreamReference.CreateFromStream(stream));
        if (!canWrite())
            throw new InvalidOperationException("Focus this Thyra tab to use the Windows clipboard.");
        Clipboard.SetContent(data);
        Clipboard.Flush();
    }

    private static void CheckDimensions(BitmapDecoder decoder)
    {
        if ((ulong)decoder.PixelWidth * decoder.PixelHeight > MaxImagePixels)
            throw new InvalidDataException("The clipboard image dimensions are too large.");
    }
}
