using System.Text.Json;

namespace NeuraveBrowser;

/// <summary>Liest die Lesezeichen anderer Browser auf diesem PC, nur auf Knopfdruck. Deren Dateien bleiben unverändert.</summary>
internal static class ForeignBookmarks
{
    static readonly string[] Browsers = [@"Google\Chrome\User Data", @"Microsoft\Edge\User Data", @"BraveSoftware\Brave-Browser\User Data"];

    public static (List<(string url, string title)> found, int files) Read()
    {
        var local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        var found = new List<(string, string)>();
        var files = 0;
        foreach (var folder in Browsers.Select(b => Path.Combine(local, b)).Where(Directory.Exists))
            try
            {
                foreach (var path in Directory.EnumerateDirectories(folder).Select(p => Path.Combine(p, "Bookmarks")).Where(File.Exists))
                {
                    found.AddRange(Parse(File.ReadAllText(path)));
                    files++;
                }
            }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
        return (found, files);
    }

    internal static List<(string url, string title)> Parse(string json)
    {
        var found = new List<(string, string)>();
        try
        {
            using var document = JsonDocument.Parse(json, new() { MaxDepth = 256 });
            if (document.RootElement.TryGetProperty("roots", out var roots) && roots.ValueKind == JsonValueKind.Object)
                foreach (var root in roots.EnumerateObject()) Walk(root.Value);
        }
        catch (JsonException) { }
        return found;

        void Walk(JsonElement node)
        {
            if (node.ValueKind != JsonValueKind.Object) return;
            string Text(string name) => node.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString()! : "";
            if (Text("url") is { Length: > 0 and < 8192 } url && Sites.IsWeb(url)) found.Add((url, Text("name")));
            if (node.TryGetProperty("children", out var children) && children.ValueKind == JsonValueKind.Array) foreach (var child in children.EnumerateArray()) Walk(child);
        }
    }
}
