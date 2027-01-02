<?php

namespace Deepglot\Support;

use Deepglot\Api\Client;

defined('ABSPATH') || exit;

/** A single short-lived challenge. Only the next normal settings poll can report a result. */
final class TranslationChain
{
    private const INSTALL = 'deepglot_chain_installation';
    public const PROBE = 'deepglot_chain_probe';
    private const CURSOR = 'deepglot_url_cache_invalidation_cursor';

    public static function instance(bool $create = false): string
    {
        $uuid = get_option(self::INSTALL, '');
        if ($uuid === '' && $create && function_exists('wp_generate_uuid4') && function_exists('add_option')) {
            add_option(self::INSTALL, wp_generate_uuid4(), '', false);
            $uuid = get_option(self::INSTALL, '');
        }
        return is_string($uuid) && preg_match('/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/D', $uuid)
            ? hash('sha256', $uuid) : '';
    }

    private static function binding(string $identity, string $instance): string
    {
        return hash('sha256', $identity . '|' . $instance . '|' . TranslationEditions::site());
    }

    public static function query(string $identity, string $cursor): string
    {
        $generation = TranslationBlocks::englishGeneration();
        if (!$generation || !preg_match('/^[a-zA-Z0-9_-]{1,128}$/D', $generation)) return '';
        $instance = self::instance(true);
        if (!$instance) return '';
        $query = '&cache_chains=2&chain_install=' . $instance . '&chain_generation=' . $generation;
        $probe = TranslationBlocks::currentProbe();
        if (!empty($probe['answer']) && $probe['after'] === $cursor && $probe['expires'] > time()
            && $probe['binding'] === self::binding($identity, $instance) && $probe['generation'] === $generation) {
            $query .= '&chain_view=' . rawurlencode($probe['answer'][0]) . '&chain_context=' . rawurlencode($probe['answer'][1]);
        }
        return $query;
    }

    public static function arm(array $probe, string $identity): void
    {
        $instance = self::instance();
        if (!$instance || !is_string($probe['nonce'] ?? null) || !preg_match('/^[a-f0-9]{64}$/D', $probe['nonce'])
            || !is_string($probe['path'] ?? null) || strlen($probe['path']) > 2048
            || !preg_match('~^/en/(?:[a-zA-Z0-9_-]+/)*[a-zA-Z0-9_-]*$~D', $probe['path'])
            || !is_int($probe['expires'] ?? null) || $probe['expires'] <= time() || $probe['expires'] > time() + 1860
            || !is_string($probe['generation'] ?? null) || $probe['generation'] !== TranslationBlocks::englishGeneration()
            || ($probe['after'] ?? null) !== Client::cacheCursorFor(get_option(self::CURSOR, []), $identity)
            || !is_array($probe['keys'] ?? null) || !$probe['keys'] || count($probe['keys']) > 128) return;
        $keys = [];
        foreach ($probe['keys'] as $key) {
            if (!is_string($key) || !preg_match('/^[a-f0-9]{40}$/D', $key) || isset($keys[$key])) return;
            $keys[$key] = true;
        }
        $next = array_intersect_key($probe, array_flip(['nonce', 'path', 'after', 'expires', 'generation']));
        $next['keys'] = $keys;
        $next['binding'] = self::binding($identity, $instance);
        $old = get_option(self::PROBE, null);
        if (($old['nonce'] ?? null) !== $probe['nonce']) self::save($old, $next);
    }

    /** Do not share Rocket's reader lock. Merge concurrent answers for this nonce against persisted state. */
    private static function save(?array $old, array $next): void
    {
        $writer = WriterLock::openForChainProbe();
        if (!$writer) return;
        try {
            if (!flock($writer, LOCK_EX)) return;
            $stored = TranslationBlocks::currentProbe();
            if ($stored !== $old) {
                if (!is_array($stored) || $stored['nonce'] !== $next['nonce'] || isset($stored['conflict'])
                    || !isset($stored['answer']) || !isset($old['nonce']) || $old['nonce'] !== $next['nonce']
                    || ($next['answer'] ?? null) === $stored['answer']) return;
                $next = $stored;
                unset($next['answer']);
                $next['conflict'] = true;
            }
            if (function_exists('wp_cache_delete')) wp_cache_delete(self::PROBE, 'options');
            update_option(self::PROBE, $next, false);
        } finally {
            fclose($writer);
        }
    }

    /** Use the exact source order before DOM replacement, including repeated text nodes. */
    public static function prepare(
        string $identity, string $path, string $url, string $html, array $nodes, array $attrs,
        array $json, array $values, callable $render
    ): ?callable {
        $probe = get_option(self::PROBE, null);
        if (!$probe) return null;
        // A normal request can end in Rocket's page cache before WordPress starts.
        // Permit its exact public uncached variant only, with every other guard intact.
        $direct = defined('WP_ROCKET_VERSION') && $path === $probe['path'] . '?nowprocket=1';
        if ((!$direct && $probe['path'] !== $path)
            || RequestInput::server('QUERY_STRING') !== ($direct ? 'nowprocket=1' : '')
            || $probe['expires'] <= time() || isset($probe['conflict'])
            || $probe['generation'] !== TranslationBlocks::englishGeneration()
            || $probe['binding'] !== self::binding($identity, self::instance())
            || $probe['after'] !== Client::cacheCursorFor(get_option(self::CURSOR, []), $identity)) return null;
        $host = wp_parse_url(get_site_url(), PHP_URL_HOST);
        if (!$host || strtolower(RequestInput::server('HTTP_HOST')) !== strtolower($host)
            || $url !== 'https://' . $host . $path || !is_ssl() || RequestInput::server('REQUEST_METHOD') !== 'GET'
            || RequestInput::server('HTTP_COOKIE') !== '' || RequestInput::server('HTTP_AUTHORIZATION') !== ''
            || is_user_logged_in() || is_admin() || is_preview() || (defined('DONOTCACHEPAGE') && DONOTCACHEPAGE)
            || http_response_code() !== 200 || stripos($html, '</body>') === false || stripos($html, '</html>') === false) return null;
        foreach (headers_list() as $header) {
            if (preg_match('/^Cache-Control\s*:.*\b(private|no-store|no-cache)\b/i', $header)) return null;
        }

        $keys = $probe['keys'];
        $view = $context = $seen = $locations = [];
        $valid = true;
        foreach ($attrs as $attr) $json[] = $attr->value;
        foreach ($json as $text) {
            if (isset($keys[sha1('de|en|' . $text)])) $valid = false;
        }
        foreach ($nodes as $i => $node) {
            $source = $node->data;
            $key = sha1('de|en|' . $source);
            if (!isset($keys[$key])) continue;
            $seen[$key] = true;
            $text = isset($values[$source]) ? $render($source, $values[$source]) : $source;
            $locations[] = $node->getNodePath();
            $view[] = [$key, hash('sha256', $text)];
            $context[] = [$key, isset($nodes[$i - 1]) ? hash('sha256', $nodes[$i - 1]->data) : null,
                isset($nodes[$i + 1]) ? hash('sha256', $nodes[$i + 1]->data) : null];
            if (count($view) > 256) break;
        }
        $valid = $valid && count($seen) === count($keys) && count($view) <= 256;
        return static function (string $output, string $beforeFilter) use ($probe, $valid, $view, $context, $locations): void {
            if (http_response_code() !== 200 || $probe['expires'] <= time()) return;
            // A final extension can duplicate text while leaving all original positions intact.
            if ($beforeFilter !== $output) $valid = false;
            $xpath = new \DOMXPath(HtmlDocument::load($output));
            foreach ($locations as $i => $location) {
                $matches = $location ? $xpath->query($location) : false;
                if (!$matches || $matches->length !== 1 || hash('sha256', $matches->item(0)->nodeValue) !== $view[$i][1]) {
                    $valid = false;
                    break;
                }
            }
            $answer = [hash('sha256', json_encode([$probe['nonce'], $view])), hash('sha256', json_encode($context))];
            $next = $probe;
            if (!$valid || (isset($probe['answer']) && $probe['answer'] !== $answer)) {
                unset($next['answer']);
                $next['conflict'] = true;
            } else {
                $next['answer'] = $answer;
            }
            if ($next !== $probe) self::save($probe, $next);
        };
    }
}
