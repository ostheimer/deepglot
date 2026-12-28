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

    public function purge(array $pathsByLanguage): bool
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

        foreach (array_keys($urls) as $url) {
            if (defined('WP_ROCKET_CACHE_PATH') && !$this->purgeRocketPage($url)) return false;
            if (function_exists('w3tc_flush_url')) w3tc_flush_url($url);
            do_action('litespeed_purge_url', $url);
        }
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
     * unrelated page below a language homepage. Only remove the public HTML
     * variants at this exact level. Never recurse, follow links or remove a dir.
     */
    private function purgeRocketPage(string $url): bool
    {
        $root = realpath(WP_ROCKET_CACHE_PATH);
        $host = (string) wp_parse_url($url, PHP_URL_HOST);
        if (!$root || !preg_match('/^[a-z0-9][a-z0-9.-]*$/iD', $host)) return true;
        $path = rtrim((string) wp_parse_url($url, PHP_URL_PATH), '/');
        $path = preg_replace_callback('/%[0-9A-F]{2}/', static fn($m) => strtolower($m[0]), $path);
        if (apply_filters('rocket_url_no_dots', false)) $host = str_replace('.', '_', $host);
        $directory = $root . '/' . $host . $path;
        if (!is_dir($directory) || realpath($directory) !== $directory) return true;
        $files = scandir($directory, SCANDIR_SORT_NONE);
        if ($files === false) return false;
        $newest = 0;
        foreach ($files as $name) {
            if (!preg_match('/^index(?:-[^\/]*)?\.html(?:_gzip)?$/D', $name)) continue;
            $file = $directory . '/' . $name;
            if (is_link($file) || !is_file($file)) continue;
            clearstatcache(true, $file);
            $newest = max($newest, (int) filemtime($file));
            wp_delete_file_from_directory($file, $directory);
            clearstatcache(true, $file);
            if (file_exists($file)) return false;
        }
        // Validators have a resolution of one second. A page written again in
        // the same second would answer a conditional request for the removed
        // page with 304. Bounded, for a clock ahead of this server.
        for ($wait = 0; $newest >= time() && $wait < 20; $wait++) usleep(100000);
        return true;
    }
}
