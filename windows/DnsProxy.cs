using System.Collections.Concurrent;
using System.Net;
using System.Net.Sockets;
using System.Text;

namespace NeuraveBrowser;

/// <summary>Verschlüsselter DNS-Anbieter (DNS-over-HTTPS). Addresses: seine festen Adressen, damit sein eigener Name nicht erst über das Netz aufgelöst werden muss.</summary>
internal sealed record DnsProvider(string Url, params string[] Addresses);

/// <summary>Lokaler Proxy nur für die Tabs. Löst Namen über den gewählten DNS-Anbieter auf und sperrt Webseiten den Zugriff
/// auf Dienste dieses PCs (127.0.0.1). Kein Mitschnitt; HTTPS bleibt Ende-zu-Ende verschlüsselt.</summary>
internal sealed class DnsProxy(Settings settings) : IDisposable
{
    /// <summary>Endungen, die nur Router und Firmennetze kennen, etwa fritz.box und speedport.ip.</summary>
    static readonly string[] LocalEndings = [".local", ".localdomain", ".box", ".ip", ".lan", ".home", ".home.arpa", ".internal", ".intranet", ".intern", ".corp"];
    /// <summary>Adressen wie in Chromium (net/dns/public/doh_provider_entry.cc). Muss zu DnsProxy.kt und DNS in ui/app.js passen.</summary>
    public static readonly Dictionary<string, DnsProvider> Providers = new()
    {
        ["cloudflare"] = new("https://cloudflare-dns.com/dns-query", "1.1.1.1", "1.0.0.1", "2606:4700:4700::1111"),
        ["google"] = new("https://dns.google/dns-query", "8.8.8.8", "8.8.4.4", "2001:4860:4860::8888"),
        ["quad9"] = new("https://dns.quad9.net/dns-query", "9.9.9.9", "149.112.112.112", "2620:fe::fe"),
        ["opendns"] = new("https://doh.opendns.com/dns-query"),
        ["dns4eu"] = new("https://protective.joindns4.eu/dns-query"),
        ["adguard"] = new("https://dns.adguard-dns.com/dns-query", "94.140.14.14", "94.140.15.15", "2a10:50c0::ad1:ff"),
        ["cleanbrowsing"] = new("https://doh.cleanbrowsing.org/doh/family-filter")
    };
    const string Mime = "application/dns-message";
    readonly TcpListener listener = new(IPAddress.Loopback, 0);
    readonly ConcurrentDictionary<string, (IPAddress[] addresses, long until)> cache = new(StringComparer.OrdinalIgnoreCase);
    volatile bool disposed;
    /// <summary>Der gewählte Anbieter und seine Verbindung. Null: das DNS des Netzes.</summary>
    volatile Tuple<string, HttpClient>? secure;
    long secureFailedUntil;

    public int Port { get; private set; }
    /// <summary>secure, fallback (Anbieter nicht erreichbar) oder system.</summary>
    public string Mode => secure == null ? "system" : Environment.TickCount64 < Interlocked.Read(ref secureFailedUntil) ? "fallback" : "secure";

    public void Start()
    {
        Apply();
        listener.Start(512);
        Port = ((IPEndPoint)listener.LocalEndpoint).Port;
        _ = Task.Run(async () =>
        {
            while (!disposed)
                try { var client = await listener.AcceptTcpClientAsync(); _ = Task.Run(() => Serve(client)); }
                catch (Exception e) when (e is SocketException or ObjectDisposedException or InvalidOperationException) { if (disposed) return; }
        });
    }

    /// <summary>Für den Selbsttest: Testdomain ohne Internet auf diesen PC legen.</summary>
    public void Map(string host) => cache[host] = ([IPAddress.Loopback], long.MaxValue);
    /// <summary>Übernimmt den Anbieter aus den Einstellungen.</summary>
    public void Apply()
    {
        var provider = settings.Dns == "custom" ? settings.DnsOwn.Length > 0 ? new DnsProvider(settings.DnsOwn) : null : Providers.GetValueOrDefault(settings.Dns);
        secure = provider == null ? null : Tuple.Create(provider.Url, Client(provider)); // Der alte Client beendet noch laufende Fragen.
        foreach (var (host, entry) in cache) if (entry.until != long.MaxValue) cache.TryRemove(host, out _);
        Interlocked.Exchange(ref secureFailedUntil, 0);
    }

    async Task<IPAddress[]> Resolve(string host)
    {
        host = host.Trim('[', ']').TrimEnd('.');
        if (IPAddress.TryParse(host, out var literal)) return [literal];
        if (host.Length is 0 or > 253) return [];
        if (host.Equals("localhost", StringComparison.OrdinalIgnoreCase) || host.EndsWith(".localhost", StringComparison.OrdinalIgnoreCase)) return [IPAddress.Loopback, IPAddress.IPv6Loopback];
        if (cache.TryGetValue(host, out var hit) && hit.until > Environment.TickCount64) return hit.addresses;
        // Namen ohne Punkt (fritz.box-Geräte, NAS) kennt nur das lokale Netz.
        var chosen = secure;
        var outside = chosen != null && host.Contains('.') && !LocalEndings.Any(end => host.EndsWith(end, StringComparison.OrdinalIgnoreCase));
        // Wechselt der Anbieter während der Frage, gehört die Antwort nicht mehr in den Speicher.
        void Keep(IPAddress[] found, long seconds) { if (ReferenceEquals(secure, chosen)) cache[host] = (found, Environment.TickCount64 + seconds * 1000); }
        if (outside && Mode == "secure")
        {
            var results = await Task.WhenAll(Ask(chosen!.Item2, chosen.Item1, host, 1), Ask(chosen.Item2, chosen.Item1, host, 28));
            if (results.All(r => r == null)) { if (ReferenceEquals(secure, chosen)) Interlocked.Exchange(ref secureFailedUntil, Environment.TickCount64 + 60_000); }
            else
            {
                var found = results.Where(r => r != null).SelectMany(r => r!.Value.list).ToArray();
                if (found.Length > 0) Keep(found, Math.Clamp(results.Where(r => r is { list.Count: > 0 }).Min(r => r!.Value.ttl), 30, 600));
                return found;
            }
        }
        try
        {
            var found = await Dns.GetHostAddressesAsync(host);
            found = [.. found.OrderBy(a => a.AddressFamily == AddressFamily.InterNetwork ? 0 : 1)];
            Keep(found, 60);
            return found;
        }
        catch (SocketException)
        {
            // Weiß auch das Netz nichts, fehlt eher die Verbindung als der Anbieter. Dann ihn gleich wieder fragen.
            if (outside && ReferenceEquals(secure, chosen)) Interlocked.Exchange(ref secureFailedUntil, 0);
            return [];
        }
    }

    static HttpClient Client(DnsProvider? provider) => new(new SocketsHttpHandler
    {
        UseProxy = false, UseCookies = false, AllowAutoRedirect = false, ConnectTimeout = TimeSpan.FromSeconds(3), PooledConnectionLifetime = TimeSpan.FromMinutes(5),
        // Den Namen des Anbieters möglichst nicht erst über das Netz auflösen.
        ConnectCallback = async (context, stop) =>
        {
            var addresses = provider is { Addresses.Length: > 0 } ? provider.Addresses.Select(IPAddress.Parse) : await Dns.GetHostAddressesAsync(context.DnsEndPoint.Host, stop);
            Exception? last = null;
            foreach (var address in addresses.OrderBy(a => a.AddressFamily == AddressFamily.InterNetwork ? 0 : 1))
            {
                var socket = new Socket(address.AddressFamily, SocketType.Stream, ProtocolType.Tcp) { NoDelay = true };
                try
                {
                    using var timeout = CancellationTokenSource.CreateLinkedTokenSource(stop);
                    timeout.CancelAfter(1200);
                    await socket.ConnectAsync(address, context.DnsEndPoint.Port, timeout.Token);
                    return new NetworkStream(socket, true);
                }
                catch (Exception e) when (e is SocketException or OperationCanceledException) { socket.Dispose(); last = e; }
            }
            throw new HttpRequestException("DNS-Anbieter nicht erreichbar", last);
        }
    }) { Timeout = TimeSpan.FromSeconds(5) };

    /// <summary>null: Anbieter nicht erreichbar. Leere Liste: kein Eintrag.</summary>
    static async Task<(List<IPAddress> list, int ttl)?> Ask(HttpClient client, string url, string host, int type)
    {
        if (Question(host, type) is not { } question) return ([], 0);
        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Post, url) { Version = HttpVersion.Version20, Content = new ByteArrayContent(question) };
            request.Content.Headers.ContentType = new(Mime);
            request.Headers.Accept.ParseAdd(Mime);
            using var response = await client.SendAsync(request);
            return response.IsSuccessStatusCode ? Answer(await response.Content.ReadAsByteArrayAsync()) : null;
        }
        catch (Exception e) when (e is HttpRequestException or TaskCanceledException or IOException) { return null; }
    }

    /// <summary>Antwortet dort wirklich ein DNS-Server?</summary>
    public static async Task<bool> Works(DnsProvider provider)
    {
        using var client = Client(provider);
        return await Ask(client, provider.Url, "example.com", 1) is { list.Count: > 0 };
    }

    /// <summary>Frage nach RFC 1035. Null, wenn der Name nicht in eine Frage passt.</summary>
    static byte[]? Question(string host, int type)
    {
        List<byte> data = [0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0];
        foreach (var label in host.Split('.'))
        {
            var bytes = Encoding.UTF8.GetBytes(label);
            if (bytes.Length is 0 or > 63) return null;
            data.Add((byte)bytes.Length);
            data.AddRange(bytes);
        }
        return [.. data, 0, 0, (byte)type, 0, 1];
    }

    /// <summary>Adressen und kürzeste Gültigkeit in Sekunden. Eine Fehlermeldung des Servers heißt „kein Eintrag“: Er ist ja erreichbar. Null: keine DNS-Antwort.</summary>
    static (List<IPAddress> list, int ttl)? Answer(byte[] data)
    {
        var list = new List<IPAddress>();
        int at = 12, ttl = 600;
        int Short(int i) => data[i] << 8 | data[i + 1];
        void Name() { while (true) { var size = data[at++]; if (size == 0) return; if (size >= 192) { at++; return; } at += size; } }
        try
        {
            if ((Short(2) & 0x8000) == 0) return null;
            for (var n = Short(4); n > 0; n--) { Name(); at += 4; }
            for (var n = Short(6); n > 0; n--)
            {
                Name();
                int type = Short(at), valid = Short(at + 4) << 16 | Short(at + 6), size = Short(at + 8);
                at += 10;
                if (type == 1 && size == 4 || type == 28 && size == 16) { list.Add(new(data.AsSpan(at, size))); ttl = Math.Min(ttl, Math.Max(0, valid)); }
                at += size;
            }
        }
        catch (Exception e) when (e is IndexOutOfRangeException or ArgumentOutOfRangeException) { return null; }
        return (list, ttl);
    }

    /// <summary>Macht aus einer Eingabe wie „dns.example“ die ganze Adresse. Null: nicht brauchbar.</summary>
    public static string? Address(string input)
    {
        var text = input.Trim();
        if (text.EndsWith("{?dns}")) text = text[..^6];
        if (text.Length is 0 or > 500 || text.Any(char.IsWhiteSpace) || !Uri.TryCreate(text.Contains("://") ? text : "https://" + text, UriKind.Absolute, out var url)) return null;
        if (url.Scheme != "https" || url.UserInfo.Length > 0 || !url.Host.Contains('.') && !url.Host.Contains(':')) return null;
        return url.GetLeftPart(UriPartial.Authority) + (url.PathAndQuery == "/" ? "/dns-query" : url.PathAndQuery);
    }

    bool Forbidden(IPAddress ip)
    {
        if (ip.IsIPv4MappedToIPv6) ip = ip.MapToIPv4();
        if (IPAddress.IsLoopback(ip) || ip.Equals(IPAddress.Any) || ip.Equals(IPAddress.IPv6Any)) return !settings.AllowLocal;
        return ip.AddressFamily == AddressFamily.InterNetworkV6 ? ip.IsIPv6Multicast || ip.IsIPv6LinkLocal : ip.GetAddressBytes()[0] is 0 or >= 224;
    }

    async Task<TcpClient?> Connect(string host, int port)
    {
        // Jede Adresse kurz versuchen, damit ein ausgefallener Server oder fehlendes IPv6 nicht alles blockiert.
        foreach (var address in (await Resolve(host)).Where(a => !Forbidden(a)).Take(4))
        {
            var client = new TcpClient(address.AddressFamily) { NoDelay = true };
            try
            {
                using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(6));
                await client.ConnectAsync(address, port, timeout.Token);
                return client;
            }
            catch (Exception e) when (e is SocketException or OperationCanceledException) { client.Dispose(); }
        }
        return null;
    }

    /// <summary>Kopfzeilen und was danach schon gelesen wurde. Null: Verbindung zu Ende oder Kopf zu groß.</summary>
    static async Task<(string[] lines, byte[] rest)?> Head(NetworkStream stream, byte[]? already = null)
    {
        var buffer = new byte[65536];
        var length = already?.Length ?? 0;
        already?.CopyTo(buffer, 0);
        int end;
        while ((end = buffer.AsSpan(0, length).IndexOf("\r\n\r\n"u8)) < 0)
        {
            if (length == buffer.Length) return null;
            var read = await stream.ReadAsync(buffer.AsMemory(length));
            if (read <= 0) return null;
            length += read;
        }
        return (Encoding.Latin1.GetString(buffer, 0, end).Split("\r\n"), buffer[(end + 4)..length]);
    }

    static byte[] Once(string first, string[] lines) => Encoding.Latin1.GetBytes(string.Join("\r\n",
        [first, .. lines.Skip(1).Where(l => !l.StartsWith("Proxy-", StringComparison.OrdinalIgnoreCase) && !l.StartsWith("Connection:", StringComparison.OrdinalIgnoreCase) && !l.StartsWith("Keep-Alive:", StringComparison.OrdinalIgnoreCase)), "Connection: close"]) + "\r\n\r\n");

    async Task Serve(TcpClient client)
    {
        using var _ = client;
        try
        {
            client.NoDelay = true;
            var stream = client.GetStream();
            if (await Head(stream) is not var (lines, start)) return;
            var parts = lines[0].Split(' ');
            if (parts.Length != 3) return;
            string host; int port;
            var forward = start;
            var tunnel = parts[0] == "CONNECT";
            if (tunnel)
            {
                var colon = parts[1].LastIndexOf(':');
                if (colon <= 0 || !int.TryParse(parts[1][(colon + 1)..], out port)) return;
                host = parts[1][..colon];
            }
            else
            {
                if (!Uri.TryCreate(parts[1], UriKind.Absolute, out var uri) || uri.Scheme != "http") return;
                (host, port) = (uri.Host, uri.Port);
                forward = [.. Once($"{parts[0]} {uri.PathAndQuery} {parts[2]}", lines), .. forward];
            }
            using var upstream = port is > 0 and < 65536 ? await Connect(host, port) : null;
            if (upstream == null)
            {
                await stream.WriteAsync("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"u8.ToArray());
                return;
            }
            var remote = upstream.GetStream();
            if (tunnel) await stream.WriteAsync("HTTP/1.1 200 Connection Established\r\n\r\n"u8.ToArray());
            if (forward.Length > 0) await remote.WriteAsync(forward);
            await Task.WhenAny(stream.CopyToAsync(remote), tunnel ? remote.CopyToAsync(stream) : Reply());

            // Auch dem Browser sagen, dass die Verbindung nur einmal gilt. Sonst schickt er darüber Anfragen an andere Server.
            async Task Reply()
            {
                byte[] left = [];
                while (await Head(remote, left) is var (answer, body))
                {
                    var early = answer[0].Split(' ').ElementAtOrDefault(1)?.StartsWith('1') == true;
                    if (early) { await stream.WriteAsync(Encoding.Latin1.GetBytes(string.Join("\r\n", answer) + "\r\n\r\n")); left = body; continue; }
                    await stream.WriteAsync((byte[])[.. Once(answer[0], answer), .. body]);
                    await remote.CopyToAsync(stream);
                    return;
                }
            }
        }
        catch (Exception e) when (e is IOException or SocketException or ObjectDisposedException) { }
    }

    public void Dispose() { disposed = true; listener.Stop(); secure?.Item2.Dispose(); }
}
