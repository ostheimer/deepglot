<?php

namespace Deepglot\Support;

use Deepglot\Config\Options;

/** Resolve path hints through local routing, never through an event-provided host. */
final class TranslationPageCache
{
    private SiteRouting $routing;
    private UrlLanguageResolver $languages;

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
        if (!preg_match('/^[a-z0-9][a-z0-9.-]*$/iD', $host)) return $complete ? null : 0;
        $host = strtolower($host);
        if (!is_dir(WP_ROCKET_CACHE_PATH)) return 0;
        $root = realpath(WP_ROCKET_CACHE_PATH);
        $trees = $root ? scandir($root, SCANDIR_SORT_NONE) : false;
        if ($trees === false) return null;
        $path = rtrim((string) wp_parse_url($url, PHP_URL_PATH), '/');
        $path = preg_replace_callback('/%[0-9A-F]{2}/', static fn($m) => strtolower($m[0]), $path);
        if (apply_filters('rocket_url_no_dots', false)) $host = str_replace('.', '_', $host);

        $newest = 0;
        foreach ($trees as $tree) {
            // A host sharing this prefix at most loses its copy of the same path.
            if ($tree !== $host && !str_starts_with($tree, $host . '-')) continue;
            // The tree itself may be a link, for example to a memory disk.
            $base = realpath($root . '/' . $tree);
            if (!$base) return null;
            if (!is_dir($base)) continue;
            $directories = [$base . $path];
            $variants = [[$base . $path, '#']];
            if ($path !== '') $variants[] = [dirname($base . $path), basename($path) . '#'];
            foreach ($variants as [$within, $prefix]) {
                if (!is_dir($within)) continue;
                $names = realpath($within) === $within ? scandir($within, SCANDIR_SORT_NONE) : false;
                if ($names === false) return null;
                foreach ($names as $name) {
                    if (str_starts_with($name, $prefix)) $directories[] = $within . '/' . $name;
                }
            }
            foreach ($directories as $directory) {
                $removed = $this->removeRocketFiles($directory);
                if ($removed === null) return null;
                $newest = max($newest, $removed);
            }
        }
        return $newest;
    }

    private function removeRocketFiles(string $directory): ?int
    {
        clearstatcache();
        if (!file_exists($directory) && !is_link($directory)) return 0;
        // An unexpected link or an unreadable directory can still be served.
        $files = realpath($directory) === $directory && is_dir($directory) ? scandir($directory, SCANDIR_SORT_NONE) : false;
        if ($files === false) return null;
        $newest = 0;
        foreach ($files as $name) {
            if (!preg_match('/^index(?:-[^\/]*)?\.html(?:_gzip)?$/D', $name)) continue;
            $file = $directory . '/' . $name;
            if (is_link($file) || !is_file($file)) return null;
            $newest = max($newest, (int) filemtime($file));
            wp_delete_file_from_directory($file, $directory);
            clearstatcache(true, $file);
            if (file_exists($file)) return null;
        }
        return $newest;
    }
}
