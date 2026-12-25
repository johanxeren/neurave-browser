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

    async Task<(HttpResponseMessage response, string url)> Get(string url, MediaHeaders headers, string? range, CoreWebView2CookieManager cookies, CancellationToken stop = default)
    {
        for (var hop = 0; ; hop++)
        {
            if (!Sites.IsWeb(url)) throw new HttpRequestException("Adresse nicht erlaubt.");
            var request = new HttpRequestMessage(HttpMethod.Get, url);
            void Add(string name, string? value) { if (!string.IsNullOrEmpty(value)) request.Headers.TryAddWithoutValidation(name, value); }
            Add("Referer", headers.Referer); Add("Origin", headers.Origin); Add("User-Agent", headers.UserAgent); Add("Range", range);
            // Cookies je Ziel neu bestimmen, damit eine Weiterleitung sie nie an eine fremde Domain trägt.
            Add("Cookie", await Cookies(cookies, url));
            var response = await http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, stop);
            if ((int)response.StatusCode is < 300 or >= 400 || response.Headers.Location is not { } location || hop == 8) return (response, url);
            response.Dispose();
            url = new Uri(new Uri(url), location).AbsoluteUri;
        }
    }

    static async Task<string> Cookies(CoreWebView2CookieManager cookies, string url)
    {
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
        while (result.Length < limit && (read = await source.ReadAsync(buffer.AsMemory(0, (int)Math.Min(buffer.Length, limit - result.Length)))) > 0) result.Write(buffer, 0, read);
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
        catch (Exception e) when (e is HttpRequestException or TaskCanceledException or IOException) { return null; }
    }

    /// <summary>Lädt eine ganze Datei. Nach einer Unterbrechung geht es an derselben Stelle weiter.</summary>
    public async Task Save(string url, MediaHeaders headers, FileStream file, Action<long, long> progress, CoreWebView2CookieManager cookies, CancellationToken stop)
    {
        for (var attempt = 1; ; attempt++)
        {
            try
            {
                var had = file.Length;
                var (response, _) = await Get(url, headers, had > 0 ? $"bytes={had}-" : null, cookies, stop);
                using (response)
                {
                    response.EnsureSuccessStatusCode();
                    if (response.StatusCode != HttpStatusCode.PartialContent) file.SetLength(0);
                    var total = response.Content.Headers.ContentLength is { } rest ? file.Length + rest : 0;
                    await Task.Run(() => Copy(response, file, total, progress, stop), CancellationToken.None);
                    if (total > 0 && file.Length < total) throw new HttpRequestException("Verbindung unterbrochen");
                }
                return;
            }
            catch (Exception e) when (!stop.IsCancellationRequested && attempt < 6 && e is OperationCanceledException or HttpIOException or IOException { InnerException: SocketException } or HttpRequestException { StatusCode: null or >= HttpStatusCode.InternalServerError or HttpStatusCode.TooManyRequests })
            {
                await Task.Delay(TimeSpan.FromSeconds(attempt), stop);
            }
        }
    }

    static async Task Copy(HttpResponseMessage response, FileStream file, long total, Action<long, long> progress, CancellationToken stop)
    {
        await using var source = await response.Content.ReadAsStreamAsync(stop);
        file.Position = file.Length;
        var buffer = new byte[1 << 17];
        while (true)
        {
            using var patience = CancellationTokenSource.CreateLinkedTokenSource(stop);
            patience.CancelAfter(TimeSpan.FromSeconds(30));
            var read = await source.ReadAsync(buffer, patience.Token);
            if (read == 0) return;
            await file.WriteAsync(buffer.AsMemory(0, read), stop);
            progress(file.Length, total);
        }
    }

    /// <summary>Beantwortet /p?u=… des Players. Große Dateien kommen in Stücken, damit der Speicher klein bleibt.</summary>
    public async Task Stream(CoreWebView2 core, CoreWebView2WebResourceRequestedEventArgs e, string url, MediaHeaders headers, CoreWebView2CookieManager? cookies = null)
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
            var lines = $"Content-Type: {response.Content.Headers.ContentType?.ToString() ?? "application/octet-stream"}\r\nCache-Control: no-store\r\nX-Final-Url: {final}\r\nContent-Length: {body.Length}";
            if (response.Content.Headers.ContentRange is { } part) lines += "\r\nContent-Range: " + part;
            e.Response = environment.CreateWebResourceResponse(body, status, response.ReasonPhrase is { Length: > 0 } r ? r : "OK", lines);
        }
        catch (Exception x) when (x is HttpRequestException or TaskCanceledException or IOException or UriFormatException or ArgumentException)
        {
            e.Response = environment.CreateWebResourceResponse(null, 502, "Bad Gateway", "");
        }
    }

    public void Dispose() => http.Dispose();
}
