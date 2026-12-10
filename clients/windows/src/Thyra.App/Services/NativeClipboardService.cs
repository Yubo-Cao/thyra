using Windows.ApplicationModel.DataTransfer;

namespace Thyra.App.Services;

// Windows clipboard APIs run on the window's STA thread.
internal static class NativeClipboardService
{
    public static async Task<string?> ReadTextAsync()
    {
        var data = Clipboard.GetContent();
        return data.Contains(StandardDataFormats.Text) ? await data.GetTextAsync() : null;
    }

    public static Task WriteTextAsync(string text)
    {
        var data = new DataPackage();
        data.SetText(text);
        Clipboard.SetContent(data);
        Clipboard.Flush();
        return Task.CompletedTask;
    }
}
