using System.Collections.Concurrent;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;

namespace NeuraveBrowser;

/// <summary>Lokaler Proxy nur für die Tabs. Löst Namen über Cloudflare DNS-over-HTTPS auf und sperrt Webseiten den Zugriff
/// auf Dienste dieses PCs (127.0.0.1). Kein Mitschnitt; HTTPS bleibt Ende-zu-Ende verschlüsselt.</summary>
internal sealed class DnsProxy(Settings settings) : IDisposable
{
    /// <summary>Endungen, die nur Router und Firmennetze kennen, etwa fritz.box und speedport.ip.</summary>
    static readonly string[] LocalEndings = [".local", ".localdomain", ".box", ".ip", ".lan", ".home", ".home.arpa", ".internal", ".intranet", ".intern", ".corp"];
    static readonly string[] Resolvers = ["https://1.1.1.1/dns-query", "https://1.0.0.1/dns-query"];
    readonly TcpListener listener = new(IPAddress.Loopback, 0);
    readonly HttpClient doh = new(new SocketsHttpHandler { UseProxy = false, ConnectTimeout = TimeSpan.FromSeconds(3) }) { Timeout = TimeSpan.FromSeconds(5) };
    readonly ConcurrentDictionary<string, (IPAddress[] addresses, long until)> cache = new(StringComparer.OrdinalIgnoreCase);
    volatile bool disposed;
    long secureFailedUntil;

    public int Port { get; private set; }
    /// <summary>secure, fallback (1.1.1.1 nicht erreichbar) oder system.</summary>
    public string Mode => !settings.SecureDns ? "system" : Environment.TickCount64 < Interlocked.Read(ref secureFailedUntil) ? "fallback" : "secure";

    public void Start()
    {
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
    public void ClearCache() { cache.Clear(); Interlocked.Exchange(ref secureFailedUntil, 0); }

    async Task<IPAddress[]> Resolve(string host)
    {
        host = host.Trim('[', ']').TrimEnd('.');
        if (IPAddress.TryParse(host, out var literal)) return [literal];
        if (host.Length is 0 or > 253) return [];
        if (host.Equals("localhost", StringComparison.OrdinalIgnoreCase) || host.EndsWith(".localhost", StringComparison.OrdinalIgnoreCase)) return [IPAddress.Loopback, IPAddress.IPv6Loopback];
        if (cache.TryGetValue(host, out var hit) && hit.until > Environment.TickCount64) return hit.addresses;
        // Namen ohne Punkt (fritz.box-Geräte, NAS) kennt nur das lokale Netz.
        if (Mode == "secure" && host.Contains('.') && !LocalEndings.Any(end => host.EndsWith(end, StringComparison.OrdinalIgnoreCase)))
        {
            var results = await Task.WhenAll(Ask(host, "A"), Ask(host, "AAAA"));
            if (results.All(r => r == null)) Interlocked.Exchange(ref secureFailedUntil, Environment.TickCount64 + 60_000);
            else
            {
                var found = results.Where(r => r != null).SelectMany(r => r!.Value.list).ToArray();
                if (found.Length > 0) cache[host] = (found, Environment.TickCount64 + Math.Clamp(results.Where(r => r is { list.Count: > 0 }).Min(r => r!.Value.ttl), 30, 600) * 1000L);
                return found;
            }
        }
        try
        {
            var found = await Dns.GetHostAddressesAsync(host);
            found = [.. found.OrderBy(a => a.AddressFamily == AddressFamily.InterNetwork ? 0 : 1)];
            cache[host] = (found, Environment.TickCount64 + 60_000);
            return found;
        }
        catch (SocketException) { return []; }
    }

    /// <summary>null: Resolver nicht erreichbar. Leere Liste: kein Eintrag.</summary>
    async Task<(List<IPAddress> list, int ttl)?> Ask(string host, string type)
    {
        foreach (var resolver in Resolvers)
            try
            {
                using var request = new HttpRequestMessage(HttpMethod.Get, $"{resolver}?name={Uri.EscapeDataString(host)}&type={type}");
                request.Headers.Accept.ParseAdd("application/dns-json");
                using var response = await doh.SendAsync(request);
                if (!response.IsSuccessStatusCode) continue;
                using var json = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
                var list = new List<IPAddress>();
                var ttl = 600;
                if (json.RootElement.TryGetProperty("Answer", out var answers))
                    foreach (var a in answers.EnumerateArray())
                        if (a.GetProperty("type").GetInt32() is 1 or 28 && IPAddress.TryParse(a.GetProperty("data").GetString(), out var ip))
                        {
                            list.Add(ip);
                            if (a.TryGetProperty("TTL", out var t)) ttl = Math.Min(ttl, t.GetInt32());
                        }
                return (list, ttl);
            }
            catch (Exception e) when (e is HttpRequestException or TaskCanceledException or JsonException or KeyNotFoundException) { }
        return null;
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

    async Task Serve(TcpClient client)
    {
        using var _ = client;
        try
        {
            client.NoDelay = true;
            var stream = client.GetStream();
            var buffer = new byte[65536];
            int length = 0, end;
            while ((end = buffer.AsSpan(0, length).IndexOf("\r\n\r\n"u8)) < 0)
            {
                if (length == buffer.Length) return;
                var read = await stream.ReadAsync(buffer.AsMemory(length));
                if (read <= 0) return;
                length += read;
            }
            var lines = Encoding.Latin1.GetString(buffer, 0, end).Split("\r\n");
            var parts = lines[0].Split(' ');
            if (parts.Length != 3) return;
            string host; int port;
            var forward = buffer[(end + 4)..length];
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
                var rest = lines.Skip(1).Where(l => !l.StartsWith("Proxy-", StringComparison.OrdinalIgnoreCase) && !l.StartsWith("Connection:", StringComparison.OrdinalIgnoreCase)).Append("Connection: close");
                forward = [.. Encoding.Latin1.GetBytes($"{parts[0]} {uri.PathAndQuery} {parts[2]}\r\n{string.Join("\r\n", rest)}\r\n\r\n"), .. forward];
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
            await Task.WhenAny(stream.CopyToAsync(remote), remote.CopyToAsync(stream));
        }
        catch (Exception e) when (e is IOException or SocketException or ObjectDisposedException) { }
    }

    public void Dispose() { disposed = true; listener.Stop(); doh.Dispose(); }
}
