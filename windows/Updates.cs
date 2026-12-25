using System.Diagnostics;
using System.Net;
using System.Security.Cryptography;
using System.Text.Json;

namespace NeuraveBrowser;

/// <summary>Sucht neue Versionen in den GitHub-Veröffentlichungen. Geladen und installiert wird erst nach einem Klick
/// und nur, wenn die Datei zur SHA-256-Prüfsumme passt, die GitHub selbst dafür angibt.</summary>
internal sealed class Updates : IDisposable
{
    const string Repo = "johanxeren/neurave-browser", Setup = "Neurave-Browser-Setup.exe";
    const long Largest = 500L << 20;
    readonly HttpClient http;
    readonly string folder;
    readonly Version current;
    readonly System.Windows.Forms.Timer timer = new() { Interval = 20_000 };
    readonly CancellationTokenSource stop = new();
    Uri? address;
    byte[] hash = [];
    /// <summary>Bleibt bis zum Start offen, damit niemand die geprüfte Datei noch austauschen kann.</summary>
    FileStream? ready;

    /// <summary>idle, checking, current, available, loading, ready, none (keine Veröffentlichung), offline oder invalid.</summary>
    public string State { get; private set; } = "idle";
    public string Version { get; private set; } = "";
    public double Part { get; private set; }
    public event Action? Changed;

    public Updates(DnsProxy proxy, string folder, string version)
    {
        this.folder = folder;
        current = Parse(version) ?? new(0, 0, 0);
        http = new(new SocketsHttpHandler { Proxy = new WebProxy($"http://127.0.0.1:{proxy.Port}"), PooledConnectionLifetime = TimeSpan.FromMinutes(5) }) { Timeout = TimeSpan.FromSeconds(30) };
        http.DefaultRequestHeaders.UserAgent.ParseAdd("NeuraveBrowser");
    }

    /// <summary>Kurz nach dem Start und dann alle sechs Stunden.</summary>
    public void Watch(Func<bool> wanted)
    {
        try { if (Directory.Exists(folder)) Directory.Delete(folder, true); } // Reste des letzten Updates
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
        timer.Tick += (_, _) => { timer.Interval = 6 * 3600_000; if (wanted()) _ = Check(false); };
        timer.Start();
    }

    void Set(string state) { State = state; if (!stop.IsCancellationRequested) Changed?.Invoke(); }

    internal static Version? Parse(string text) =>
        System.Version.TryParse(text.TrimStart('v', 'V').Split('+', '-')[0], out var v) ? new(v.Major, v.Minor, Math.Max(0, v.Build)) : null;

    /// <summary>Liest die Antwort von GitHub. Null, wenn Version, Datei oder Prüfsumme fehlen oder die Adresse nicht zum Repository gehört.</summary>
    internal static (Version version, Uri address, byte[] hash)? Read(string json)
    {
        try
        {
            using var document = JsonDocument.Parse(json);
            if (Parse(document.RootElement.GetProperty("tag_name").GetString() ?? "") is not { } version) return null;
            foreach (var asset in document.RootElement.GetProperty("assets").EnumerateArray())
            {
                if (asset.GetProperty("name").GetString() != Setup) continue;
                var url = asset.GetProperty("browser_download_url").GetString() ?? "";
                if (!url.StartsWith($"https://github.com/{Repo}/releases/download/", StringComparison.OrdinalIgnoreCase)) return null;
                if (!asset.TryGetProperty("digest", out var digest) || digest.GetString() is not { Length: 71 } sum || !sum.StartsWith("sha256:")) return null;
                return (version, new Uri(url), Convert.FromHexString(sum[7..]));
            }
            return null;
        }
        catch (Exception e) when (e is JsonException or KeyNotFoundException or InvalidOperationException or FormatException) { return null; }
    }

    public async Task Check(bool asked)
    {
        if (State is "checking" or "loading" or "ready" || !asked && State == "available") return;
        if (asked) Set("checking");
        try
        {
            using var response = await http.GetAsync($"https://api.github.com/repos/{Repo}/releases/latest", stop.Token);
            if (response.StatusCode == HttpStatusCode.NotFound) { Set("none"); return; }
            response.EnsureSuccessStatusCode();
            if (Read(await response.Content.ReadAsStringAsync(stop.Token)) is not { } found) { Set("none"); return; }
            if (found.version <= current) { Set("current"); return; }
            (Version, address, hash) = (found.version.ToString(), found.address, found.hash);
            Set("available");
        }
        catch (Exception e) when (e is HttpRequestException or OperationCanceledException or IOException) { Set(asked ? "offline" : "idle"); }
    }

    /// <summary>Lädt den Installer und prüft ihn. Danach wartet er darauf, dass der Browser schließt.</summary>
    public async Task<bool> Load()
    {
        if (address == null || State is "loading" or "ready") return false;
        Part = 0;
        Set("loading");
        var path = Path.Combine(folder, $"Neurave-Browser-{Version}.exe");
        try
        {
            Directory.CreateDirectory(folder);
            using (var response = await http.GetAsync(address, HttpCompletionOption.ResponseHeadersRead, stop.Token))
            {
                response.EnsureSuccessStatusCode();
                var total = response.Content.Headers.ContentLength ?? 0;
                await using var source = await response.Content.ReadAsStreamAsync(stop.Token);
                await using var file = new FileStream(path, FileMode.Create, FileAccess.Write, FileShare.None);
                var buffer = new byte[1 << 17];
                while (true)
                {
                    using var patience = CancellationTokenSource.CreateLinkedTokenSource(stop.Token);
                    patience.CancelAfter(TimeSpan.FromSeconds(30));
                    var read = await source.ReadAsync(buffer, patience.Token);
                    if (read == 0) break;
                    if (file.Length + read > Largest) throw new InvalidDataException();
                    await file.WriteAsync(buffer.AsMemory(0, read), stop.Token);
                    var part = total > 0 ? Math.Min(1, (double)file.Position / total) : 0;
                    if (part - Part >= .01) { Part = part; Set("loading"); }
                }
            }
            ready = new(path, FileMode.Open, FileAccess.Read, FileShare.Read);
            if (!CryptographicOperations.FixedTimeEquals(await SHA256.HashDataAsync(ready, stop.Token), hash)) throw new InvalidDataException();
            Set("ready");
            return true;
        }
        catch (Exception e) when (e is HttpRequestException or OperationCanceledException or IOException or UnauthorizedAccessException or InvalidDataException)
        {
            ready?.Dispose();
            ready = null;
            try { File.Delete(path); } catch (Exception x) when (x is IOException or UnauthorizedAccessException) { }
            Set(e is InvalidDataException ? "invalid" : "offline");
            return false;
        }
    }

    public void Cancel() { ready?.Dispose(); ready = null; Set("available"); }

    /// <summary>Der Installer wartet selbst, bis dieses Programm beendet ist, und öffnet danach die neue Version.</summary>
    public void Launch()
    {
        if (ready == null) return;
        try { Process.Start(new ProcessStartInfo(ready.Name, "/S /NEUSTART") { UseShellExecute = false })?.Dispose(); }
        catch (System.ComponentModel.Win32Exception) { }
    }

    public void Dispose() { stop.Cancel(); timer.Dispose(); ready?.Dispose(); http.Dispose(); }
}
