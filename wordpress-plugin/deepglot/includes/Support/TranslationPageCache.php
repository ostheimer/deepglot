<?php

namespace Deepglot\Support;

use Deepglot\Config\Options;

/** Resolve path hints through local routing, never through an event-provided host. */
final class TranslationPageCache
{
    private SiteRouting $routing;
    private UrlLanguageResolver $languages;
    /** Directory listings of one purge. Many pages share a parent and the same trees. */
    private array $listings = [];
    private array $trees = [];

    public function __construct(Options $options)
    {
        $this->languages = new UrlLanguageResolver($options->getSourceLanguage(), $options->getTargetLanguages());
        $this->routing = new SiteRouting(
            $this->languages,
            get_site_url(),
            $options->getRoutingMode(),
            $options->getDomainMappings(),
            $options->getUrlSlugMappings()
        );
    }

    /** A complete purge refuses to succeed for a host whose cache directory it cannot name. */
    public function purge(array $pathsByLanguage, bool $complete = false): bool
    {
        $this->listings = $this->trees = [];
        $site = strtolower((string) wp_parse_url(get_site_url(), PHP_URL_HOST));
        $urls = [];
        foreach ($pathsByLanguage as $language => $paths) {
            if (!in_array($language, $this->routing->getTargetLanguages(), true)) continue;
            foreach (array_unique($paths) as $path) {
                if (!$this->safePath($path)) continue;
                $detected = $this->routing->detectLanguage($path) ?? $this->languages->detectLanguageFromPath($path);
                if ($detected !== null && $detected !== $language) continue;
                $canonical = $detected ? $this->routing->getCanonicalPath($path, $language) : $path;
                $url = $this->routing->buildUrlForLanguage($canonical, $language);
                if (!$this->safePath((string) wp_parse_url($url, PHP_URL_PATH))
                    || $this->routing->isWordPressInfrastructureUrl($url)) continue;
                $urls[$url] = true;
                // A group always names its page as "/en/...". On a separate
                // language host that page is stored without the prefix.
                $prefix = '/' . $language . '/';
                if ($complete && str_starts_with($path, $prefix)
                    && strtolower((string) wp_parse_url($url, PHP_URL_HOST)) !== $site) {
                    $urls[$this->routing->buildUrlForLanguage(substr($path, strlen($prefix) - 1), $language)] = true;
                }
            }
        }

        $newest = 0;
        foreach (array_keys($urls) as $url) {
            if (defined('WP_ROCKET_CACHE_PATH')) {
                $removed = $this->purgeRocketPage($url, $complete);
                if ($removed === null) return false;
                $newest = max($newest, $removed);
            }
            if (function_exists('w3tc_flush_url')) w3tc_flush_url($url);
            do_action('litespeed_purge_url', $url);
        }
        // Validators have a resolution of one second. A page written again in
        // the same second would answer a conditional request for the removed
        // page with 304. Wait once for all pages, bounded for a clock ahead.
        for ($wait = 0; $newest >= time() && $wait < 20; $wait++) usleep(100000);
        return true;
    }

    private function safePath(string $path): bool
    {
        if (!str_starts_with($path, '/') || strlen($path) > 2048 || str_contains($path, '//')
            || preg_match('/%(?![0-9a-f]{2})|%2f/i', $path)) return false;
        $decoded = rawurldecode($path);
        return !preg_match('~[\x00-\x1f\x7f\\\\%?#*]|(?:^|/)\.{1,2}(?:/|$)~', $decoded);
    }

    /**
     * rocket_clean_files() recursively removes descendants, including every
     * unrelated page below a language homepage. Remove only the HTML files of
     * this page. Never recurse, follow links or remove a directory.
     *
     * WP Rocket 3.24.5 keeps the copies of one page in several places:
     * - mobile, WebP, HTTPS and cookie variants differ in the file name;
     * - query strings use a directory "<path>/#<query>" (or "<path>#<query>"
     *   without the trailing slash). "#" cannot belong to a subpage: Rocket
     *   writes it for "?" only, and an encoded one stays "%23" in the path;
     * - signed-in users have the same tree below "<host>-<user>-<secret>".
     *
     * Returns the newest modification time removed. Null if any copy may
     * remain, so that the caller does not acknowledge the switch.
     */
    private function purgeRocketPage(string $url, bool $complete): ?int
    {
        $host = (string) wp_parse_url($url, PHP_URL_HOST);
        if (!preg_match('/^[a-z0-9][a-z0-9._-]*$/iD', $host)) return $complete ? null : 0;
        $host = strtolower($host);
        $path = rtrim((string) wp_parse_url($url, PHP_URL_PATH), '/');
        $path = preg_replace_callback('/%[0-9A-F]{2}/', static fn($m) => strtolower($m[0]), $path);
        $trees = $this->trees[$host] ??= $this->rocketTrees($host);
        if ($trees === [null]) return null;

        $newest = 0;
        foreach ($trees as $base => $certain) {
            $directories = [$base];
            // Rocket stores every spelling of an address on its own ("/%66lowers/").
            // WordPress finds a page regardless of upper and lower case.
            $segments = $path === '' ? [] : explode('/', $this->spelling(substr($path, 1)));
            foreach ($segments as $depth => $segment) {
                $parents = $directories;
                $directories = [];
                foreach ($parents as $parent) {
                    // Everything but the last part must be a directory without a query.
                    if (!is_dir($parent)) continue;
                    $names = $this->names($parent);
                    if ($names === null) return null;
                    foreach ($names as $name) {
                        $end = $depth === count($segments) - 1 ? strpos($name, '#') : false;
                        if ($this->spelling($end === false ? $name : substr($name, 0, $end)) === $segment) {
                            $directories[] = $parent . '/' . $name;
                        }
                    }
                }
            }
            foreach ($directories as $directory) {
                if (!is_dir($directory)) continue;
                $names = $this->names($directory);
                if ($names === null) return null;
                foreach ($names as $name) {
                    if ($name[0] === '#') $directories[] = $directory . '/' . $name;
                }
            }
            foreach ($directories as $directory) {
                $removed = $this->removeRocketFiles($directory, $certain);
                if ($removed === null) return null;
                $newest = max($newest, $removed);
            }
        }
        return $newest;
    }

    /**
     * Resolved directory => whether it is proven to belong to this host.
     *
     * Rocket reads the secret of a user tree from the config file of the
     * requested host and serves no host without such a file. A name that only
     * starts alike ("<host>-other.example") therefore belongs to somebody else.
     * A tree with a former secret can no longer be served. Never log the secret.
     *
     * @return array<string, bool>|array{null}
     */
    private function rocketTrees(string $host): array
    {
        if (!is_dir(WP_ROCKET_CACHE_PATH)) return [];
        $root = realpath(WP_ROCKET_CACHE_PATH);
        $names = $root ? $this->scan($root) : null;
        if ($names === null) return [null];
        $config = defined('WP_ROCKET_CONFIG_PATH') && is_dir(WP_ROCKET_CONFIG_PATH)
            ? $this->scan(WP_ROCKET_CONFIG_PATH) : [];
        if ($config === null) return [null];
        $folder = apply_filters('rocket_url_no_dots', false)
            ? static fn($value) => str_replace('.', '_', $value) : static fn($value) => $value;

        $prefix = $folder($host) . '-';
        $secrets = $others = [];
        foreach ($config as $file) {
            if (!str_ends_with($file, '.php')) continue;
            $site = strtolower(substr($file, 0, -4));
            $own = $site === $host || str_starts_with($site, $host . '.');
            if (!$own && !str_starts_with($folder($site), $prefix)) continue;
            $secret = $this->rocketSecret(rtrim(WP_ROCKET_CONFIG_PATH, '/\\') . '/' . $file);
            if ($own) {
                // Rocket may be writing this file right now. Without the secret,
                // user copies of this page could remain unnoticed.
                if ($secret === null && preg_grep('/^' . preg_quote($prefix, '/') . '/', $names)) return [null];
                if ((string) $secret !== '') $secrets[$secret] = true;
                continue;
            }
            // "<host>.<directory>.php" does not mark where the host ends.
            for ($end = strlen($site); $end; $end = (int) strrpos(substr($site, 0, $end), '.')) {
                $others[$folder(substr($site, 0, $end))][$secret ?? '*'] = true;
            }
        }

        $trees = [];
        foreach ($names as $name) {
            $certain = $name === $folder($host);
            foreach ($certain ? [] : array_keys($secrets) as $secret) {
                $user = $this->rocketUser($name, $folder($host), (string) $secret);
                if ($user === null) continue;
                $foreign = [];
                foreach ($others as $other => $known) {
                    if (!isset($known[$secret]) && !isset($known['*'])) continue;
                    $foreign[] = $this->rocketUser($name, (string) $other, (string) $secret);
                }
                $foreign = array_filter($foreign, 'is_string');
                // One installation can hold "a.example" and "a.example-b.example".
                // An account that does not exist cannot be the owner here.
                if ($foreign && !$this->rocketUserExists($user)) continue;
                $certain = !array_filter($foreign, [$this, 'rocketUserExists']);
                // Both readings are possible: keep the files, but do not confirm.
                if (!$certain) $trees[$root . '/' . $name] = false;
                break;
            }
            if (!$certain) continue;
            // The tree itself may be a link, for example to a memory disk.
            $base = realpath($root . '/' . $name);
            if (!$base) return [null];
            if (is_dir($base)) $trees[$base] = true;
        }
        return $trees;
    }

    /** Null if the file cannot be read completely. Empty if Rocket has no secret. */
    private function rocketSecret(string $file): ?string
    {
        $code = is_readable($file) ? @file_get_contents($file) : false;
        return $code !== false && preg_match('/\$rocket_secret_cache_key\s*=\s*\'([a-z0-9_-]*)\'\s*;/', $code, $match) ? $match[1] : null;
    }

    /** User part of "<host>-<user>-<secret>". Null if the name has another form. */
    private function rocketUser(string $name, string $host, string $secret): ?string
    {
        $length = strlen($name) - strlen($host) - strlen($secret) - 2;
        return $length > 0 && str_starts_with($name, $host . '-') && str_ends_with($name, '-' . $secret)
            ? substr($name, strlen($host) + 1, $length) : null;
    }

    private function rocketUserExists(string $user): bool
    {
        // "loggedin" is the shared tree of all accounts.
        return $user === 'loggedin' || !function_exists('get_user_by')
            || (bool) get_user_by('login', rawurldecode($user));
    }

    private function spelling(string $name): string
    {
        $name = rawurldecode($name);
        return function_exists('mb_strtolower') ? mb_strtolower($name, 'UTF-8') : strtolower($name);
    }

    /** Names for finding copies. The files themselves are always listed again. */
    private function names(string $directory): ?array
    {
        if (!array_key_exists($directory, $this->listings)) $this->listings[$directory] = $this->listing($directory);
        return $this->listings[$directory];
    }

    private function listing(string $directory): ?array
    {
        $real = realpath($directory);
        // Elsewhere than named means a link. Windows returns other separators.
        if (!$real || str_replace('\\', '/', $real) !== str_replace('\\', '/', $directory)) return null;
        return $this->scan($directory);
    }

    /** A warning would write the path, and with it the secret of a user tree, into the error log. */
    private function scan(string $directory): ?array
    {
        $names = is_readable($directory) ? @scandir($directory, SCANDIR_SORT_NONE) : false;
        return $names === false ? null : $names;
    }

    private function removeRocketFiles(string $directory, bool $certain): ?int
    {
        clearstatcache();
        if (!file_exists($directory) && !is_link($directory)) return 0;
        // An unexpected link or an unreadable directory can still be served.
        $files = is_dir($directory) ? $this->listing($directory) : null;
        if ($files === null) return null;
        $newest = 0;
        foreach ($files as $name) {
            if (!preg_match('/^index(?:-[^\/]*)?\.html(?:_gzip)?$/D', $name)) continue;
            $file = $directory . '/' . $name;
            if (!$certain || is_link($file) || !is_file($file)) return null;
            $newest = max($newest, (int) @filemtime($file));
            wp_delete_file_from_directory($file, $directory);
            clearstatcache(true, $file);
            if (file_exists($file)) return null;
        }
        return $newest;
    }
}
