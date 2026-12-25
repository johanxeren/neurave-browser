using System.Text.RegularExpressions;

namespace NeuraveBrowser;

internal static partial class Sites
{
    /// <summary>Anmeldefenster dieser Anbieter dürfen sich nach einem Klick öffnen.</summary>
    static readonly string[] Login =
    [
        "accounts.google.com", "appleid.apple.com", "login.microsoftonline.com", "login.live.com", "github.com",
        "www.facebook.com", "discord.com", "www.paypal.com", "id.twitch.tv", "steamcommunity.com", "x.com", "api.twitter.com"
    ];

    public static bool IsWeb(string url) => url.StartsWith("http://", StringComparison.OrdinalIgnoreCase) || url.StartsWith("https://", StringComparison.OrdinalIgnoreCase);
    public static string Host(string url) => Uri.TryCreate(url, UriKind.Absolute, out var u) ? u.Host : "";
    public static bool IsLogin(string url) => url.StartsWith("https://") && Login.Contains(Host(url), StringComparer.OrdinalIgnoreCase);

    /// <summary>Registrierbare Domain, vereinfacht: kennt Endungen wie co.uk oder com.au.</summary>
    public static string Site(string url)
    {
        var host = Host(url);
        if (Uri.CheckHostName(host) is UriHostNameType.IPv4 or UriHostNameType.IPv6) return host;
        var p = host.Split('.');
        if (p.Length < 3) return host;
        var take = p[^1].Length == 2 && (p[^2] is "co" or "com" or "org" or "net" or "gov" or "ac" or "edu" or "or" or "ne") ? 3 : 2;
        return string.Join('.', p[^take..]);
    }

    [GeneratedRegex(@"^(?:[\w-]+\.)+[a-z][a-z0-9-]{1,}(?::\d+)?(?:[/?#].*)?$", RegexOptions.IgnoreCase)]
    private static partial Regex Domain();
    [GeneratedRegex(@"^(?:localhost|\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-f:]+\])(?::\d+)?(?:[/?#].*)?$", RegexOptions.IgnoreCase)]
    private static partial Regex Local();

    /// <summary>Macht aus einer Eingabe eine Adresse oder eine Suche. Andere Schemata als http(s) werden gesucht, nie geöffnet.</summary>
    public static string? Address(string? input, string search)
    {
        var text = (input ?? "").Trim();
        if (text.Length == 0) return null;
        // Zugangsdaten in der Adresse weglassen. Die Seite fragt selbst danach, und an die Suchmaschine dürfen sie nie gehen.
        if (IsWeb(text) && Uri.TryCreate(text, UriKind.Absolute, out var u)) return u.UserInfo.Length == 0 ? u.AbsoluteUri : new UriBuilder(u) { UserName = "", Password = "" }.Uri.AbsoluteUri;
        if (text.Length > 4096) text = text[..4096];
        if (!text.Contains(' '))
        {
            if (Local().IsMatch(text) && Uri.TryCreate("http://" + text, UriKind.Absolute, out var local)) return local.AbsoluteUri;
            if (Domain().IsMatch(text) && Uri.TryCreate("https://" + text, UriKind.Absolute, out var guess)) return guess.AbsoluteUri;
        }
        return Search(text, search);
    }

    public static string Search(string text, string engine) =>
        engine switch
        {
            "duckduckgo" => "https://duckduckgo.com/?q=",
            "startpage" => "https://www.startpage.com/do/search?q=",
            "ecosia" => "https://www.ecosia.org/search?q=",
            "bing" => "https://www.bing.com/search?q=",
            _ => "https://www.google.com/search?q="
        } + Uri.EscapeDataString(text.Length > 2000 ? text[..2000] : text);
}
