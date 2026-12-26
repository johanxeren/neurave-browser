using System.Globalization;
using System.Net;
using System.Net.Sockets;
using Microsoft.Web.WebView2.Core;

namespace NeuraveBrowser;

internal sealed record MediaHeaders(string Referer, string Origin, string UserAgent);

/// <summary>Lädt Manifeste und Videodaten für den eigenen Player mit denselben Kopfzeilen, die auch die Seite verwendet hat.</summary>
internal sealed class MediaClient(DnsProxy proxy) : IDisposable
{
    const int Chunk = 4 << 20, Limit = 96 << 20;
    readonly HttpClient http = new(new SocketsHttpHandler
    {
        Proxy = new WebProxy($"http://127.0.0.1:{proxy.Port}"), UseCookies = false, AllowAutoRedirect = false,
        AutomaticDecompression = DecompressionMethods.All, PooledConnectionLifetime = TimeSpan.FromMinutes(5)
    })
    { Timeout = TimeSpan.FromSeconds(30), DefaultRequestVersion = HttpVersion.Version20 };

    async Task<(HttpResponseMessage response, string url)> Get(string url, MediaHeaders headers, string? range, CoreWebView2CookieManager? cookies, CancellationToken stop = default, string tag = "", bool plain = false)
    {
        for (var hop = 0; ; hop++)
        {
            if (!Sites.IsWeb(url)) throw new HttpRequestException("Adresse nicht erlaubt.");
            var request = new HttpRequestMessage(HttpMethod.Get, url);
            void Add(string name, string? value) { if (!string.IsNullOrEmpty(value)) request.Headers.TryAddWithoutValidation(name, value); }
            Add("Referer", headers.Referer); Add("Origin", headers.Origin); Add("User-Agent", headers.UserAgent); Add("Range", range);
            if (range != null) Add("If-Range", tag);
            // Eine ganze Datei nie gepackt laden, sonst passen Größe und Fortsetzung nicht zusammen.
            if (plain) Add("Accept-Encoding", "identity");
            // Cookies je Ziel neu bestimmen, damit eine Weiterleitung sie nie an eine fremde Domain trägt.
            Add("Cookie", await Cookies(cookies, url));
            var response = await http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, stop);
            if ((int)response.StatusCode is < 300 or >= 400 || response.Headers.Location is not { } location || hop == 8) return (response, url);
            response.Dispose();
            url = new Uri(new Uri(url), location).AbsoluteUri;
        }
    }

    static async Task<string> Cookies(CoreWebView2CookieManager? cookies, string url)
    {
        if (cookies == null) return "";
        try { return string.Join("; ", (await cookies.GetCookiesAsync(url)).Select(c => c.Name + "=" + c.Value)); }
        // Der private Tab ist schon geschlossen, seine Cookies gibt es nicht mehr.
        catch (Exception e) when (e is InvalidOperationException or System.Runtime.InteropServices.COMException) { return ""; }
    }

    static async Task<MemoryStream> Read(HttpContent content, int limit)
    {
        await using var source = await content.ReadAsStreamAsync();
        var result = new MemoryStream();
        var buffer = new byte[81920];
        int read;
        while (result.Length < limit && (read = await Patient(source, buffer.AsMemory(0, (int)Math.Min(buffer.Length, limit - result.Length)))) > 0) result.Write(buffer, 0, read);
        result.Position = 0;
        return result;
    }

    public async Task<(string body, string url, string mime)?> Manifest(string url, MediaHeaders headers, CoreWebView2CookieManager cookies)
    {
        try
        {
            var (response, final) = await Get(url, headers, null, cookies);
            using var _ = response;
            if (!response.IsSuccessStatusCode) return null;
            using var data = await Read(response.Content, 1 << 20);
            return (new StreamReader(data).ReadToEnd(), final, response.Content.Headers.ContentType?.MediaType ?? "");
        }
        catch (Exception e) when (e is HttpRequestException or OperationCanceledException or IOException) { return null; }
    }

    /// <summary>Was über eine halb geladene Datei bekannt ist. Tag (ETag oder Datum) zeigt, ob der Server noch dieselbe Datei hat.</summary>
    internal sealed class Progress
    {
        public long Received, Total;
        public string Tag = "";
        /// <summary>Webseiten sind hier nie gemeint. Kommt trotzdem eine, ist der Link abgelaufen.</summary>
        public bool AllowPage;
    }

    /// <summary>Lädt eine ganze Datei. Was schon in der Datei steht, wird fortgesetzt, sofern der Server noch dieselbe Datei hat.</summary>
    public async Task Save(string url, MediaHeaders headers, FileStream file, Progress state, CoreWebView2CookieManager? cookies, CancellationToken stop)
    {
        for (var attempt = 1; ; attempt++)
        {
            var had = file.Length;
            try
            {
                var (response, _) = await Get(url, headers, had > 0 ? $"bytes={had}-" : null, cookies, stop, had > 0 ? state.Tag : "", true);
                using (response)
                {
                    var part = response.Content.Headers.ContentRange;
                    if (response.StatusCode == HttpStatusCode.RequestedRangeNotSatisfiable && had > 0)
                    {
                        if (part?.Length == had) return; // Es fehlte nur noch das Ende der Verbindung.
                        file.SetLength(0);
                        throw new HttpRequestException("Teildatei passt nicht mehr");
                    }
                    response.EnsureSuccessStatusCode();
                    if (!state.AllowPage && response.Content.Headers.ContentType?.MediaType == "text/html") throw new HttpRequestException("Webseite statt Datei", null, HttpStatusCode.Gone);
                    if (response.StatusCode == HttpStatusCode.PartialContent)
                    {
                        // Andere Stelle oder andere Größe: Das ist nicht mehr dieselbe Datei. Von vorn.
                        if (part?.From != had || state.Total > 0 && part.Length is { } size && size != state.Total) { file.SetLength(0); state.Total = 0; throw new HttpRequestException("Teildatei passt nicht mehr"); }
                    }
                    else file.SetLength(0);
                    state.Tag = response.Headers.ETag is { IsWeak: false } tag ? tag.Tag : response.Content.Headers.LastModified?.ToString("R", CultureInfo.InvariantCulture) ?? "";
                    state.Total = part?.Length ?? (response.Content.Headers.ContentLength is { } rest ? file.Length + rest : 0);
                    state.Received = file.Length;
                    if (Space(file.Name) is { } space && state.Total - file.Length > space) throw new IOException("Zu wenig Speicherplatz");
                    await Task.Run(() => Copy(response, file, state, stop), CancellationToken.None);
                    if (state.Total > 0 && file.Length < state.Total) throw new HttpRequestException("Verbindung unterbrochen");
                }
                return;
            }
            catch (Exception e) when (!stop.IsCancellationRequested && (attempt < 6 || file.Length > had) && Passing(e))
            {
                // Kam etwas an, zählt der Versuch nicht. Eine wacklige Leitung darf beliebig oft abreißen.
                if (file.Length > had) attempt = 1;
                await Task.Delay(TimeSpan.FromSeconds(attempt), stop);
            }
        }
    }

    /// <summary>Fehler der Verbindung, bei denen ein neuer Versuch lohnt.</summary>
    public static bool Passing(Exception e) => e is OperationCanceledException or HttpIOException or IOException { InnerException: SocketException }
        or HttpRequestException { StatusCode: null or >= HttpStatusCode.InternalServerError or HttpStatusCode.TooManyRequests or HttpStatusCode.RequestTimeout };

    static long? Space(string path)
    {
        try { return new DriveInfo(Path.GetPathRoot(path)!).AvailableFreeSpace; }
        catch (Exception e) when (e is ArgumentException or IOException or UnauthorizedAccessException) { return null; } // Netzlaufwerk
    }

    static async Task Copy(HttpResponseMessage response, FileStream file, Progress state, CancellationToken stop)
    {
        await using var source = await response.Content.ReadAsStreamAsync(stop);
        file.Position = file.Length;
        var buffer = new byte[1 << 17];
        while (true)
        {
            var read = await Patient(source, buffer, stop);
            if (read == 0) return;
            await file.WriteAsync(buffer.AsMemory(0, read), stop);
            state.Received = file.Length;
        }
    }

    /// <summary>Liest das nächste Stück. Kommt 30 Sekunden lang nichts, gilt die Verbindung als abgerissen.</summary>
    static async Task<int> Patient(Stream source, Memory<byte> buffer, CancellationToken stop = default)
    {
        using var patience = CancellationTokenSource.CreateLinkedTokenSource(stop);
        patience.CancelAfter(TimeSpan.FromSeconds(30));
        return await source.ReadAsync(buffer, patience.Token);
    }

    /// <summary>Beantwortet /p?u=… des Players. Große Dateien kommen in Stücken, damit der Speicher klein bleibt.</summary>
    public async Task Stream(CoreWebView2 core, CoreWebView2WebResourceRequestedEventArgs e, string url, MediaHeaders headers, CoreWebView2CookieManager? cookies = null, Action<int, long, MemoryStream>? loaded = null)
    {
        var environment = core.Environment;
        try
        {
            var range = e.Request.Headers.Contains("Range") ? e.Request.Headers.GetHeader("Range") : null;
            // Nur offene Bereiche ("bytes=0-") kommen vom Videoelement und werden gestückelt.
            if (range != null && range.EndsWith('-') && long.TryParse(range.AsSpan("bytes=".Length, range.Length - "bytes=-".Length), CultureInfo.InvariantCulture, out var from))
                range = $"bytes={from}-{from + Chunk - 1}";
            var (response, final) = await Get(url, headers, range, cookies ?? core.CookieManager);
            using var _ = response;
            var body = await Read(response.Content, Limit);
            var status = (int)response.StatusCode;
            // Eine abgeschnittene Antwort würde als ganze durchgehen und eine kaputte Datei ergeben.
            if (loaded != null && status == 200 && body.Length >= Limit) { e.Response = environment.CreateWebResourceResponse(null, 413, "Zu groß", ""); return; }
            loaded?.Invoke(status, response.Content.Headers.ContentRange?.Length ?? body.Length, body);
            var lines = $"Content-Type: {response.Content.Headers.ContentType?.ToString() ?? "application/octet-stream"}\r\nCache-Control: no-store\r\nX-Final-Url: {final}\r\nContent-Length: {body.Length}";
            if (response.Content.Headers.ContentRange is { } part) lines += "\r\nContent-Range: " + part;
            e.Response = environment.CreateWebResourceResponse(body, status, response.ReasonPhrase is { Length: > 0 } r ? r : "OK", lines);
        }
        catch (Exception x) when (x is HttpRequestException or OperationCanceledException or IOException or UriFormatException or ArgumentException)
        {
            e.Response = environment.CreateWebResourceResponse(null, 502, "Bad Gateway", "");
        }
    }

    public void Dispose() => http.Dispose();
}
