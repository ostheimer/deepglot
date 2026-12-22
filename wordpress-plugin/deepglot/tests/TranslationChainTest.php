<?php
use Deepglot\Api\Client;
use Deepglot\Config\Options;
use Deepglot\Frontend\HtmlTranslator;
use Deepglot\Support\TranslationCache;
use Deepglot\Support\TranslationChain;
use Deepglot\Sync\SettingsSync;

require_once __DIR__ . '/../includes/Autoloader.php';
(new Deepglot\Autoloader(__DIR__ . '/../includes'))->register();
define('DAY_IN_SECONDS', 86400);
function get_site_url() { return 'https://example.test'; }
function is_ssl() { return true; }
function is_user_logged_in() { return false; }
function is_preview() { return false; }
function is_admin() { return false; }
function wp_generate_uuid4() { return '00000000-0000-4000-8000-000000000001'; }
function get_option($key, $default = false) { return $GLOBALS['opts'][$key] ?? $default; }
function update_option($key, $value) { $GLOBALS['opts'][$key] = $value; return true; }
function add_option($key, $value) { return update_option($key, $value); }
function wp_parse_args($args, $defaults = []) { return array_merge($defaults, $args); }
function untrailingslashit($value) { return rtrim($value, '/'); }
function __($value) { return $value; }
function apply_filters($key, $value) { return $value; }
function chainCheck($ok, $message) { if (!$ok) throw new RuntimeException($message); }

$opts = [Options::OPTION_KEY => ['enabled' => true, 'api_key' => 'example', 'source_language' => 'de',
    'api_base_url' => 'https://example.test/api', 'target_languages' => ['en'], 'target_language_generations' => ['en' => 'gen']]];
$options = new Options();
$client = new Client($options);
$identity = Client::configurationIdentityForOptions($options);
$cache = new class extends TranslationCache {
    public function getMany(array $texts, string $from, string $to): array {
        return ['Blume' => 'Flower', 'Baum' => 'Tree'];
    }
};
$translator = new HtmlTranslator($client, $options, $cache, null, null, static function () {});
$sync = new SettingsSync($options, $client);
$apply = new ReflectionMethod($sync, 'applyCacheInvalidations');
if (PHP_VERSION_ID < 80100) $apply->setAccessible(true);
$path = '/en/flowers/';
$nonce = hash('sha256', 'first');
$key = sha1('de|en|Blume');
$probe = ['path' => $path, 'after' => '0', 'nonce' => $nonce, 'keys' => [$key],
    'generation' => 'gen', 'expires' => time() + 300];
$query = fn() => TranslationChain::query($identity, '0');
chainCheck(str_contains($query(), 'chain_install=' . hash('sha256', wp_generate_uuid4())), 'Installation absent');
$arm = function ($payload) use ($apply, $sync, $identity) {
    return $apply->invoke($sync, ['chainProbe' => $payload, 'cacheInvalidations' => ['entries' => []]], $identity, '0');
};
$arm(['after' => '1'] + $probe);
chainCheck(!isset($opts[TranslationChain::PROBE]), 'Wrong cursor armed');
$arm($probe);
$_SERVER['HTTP_HOST'] = 'example.test';
$_SERVER['REQUEST_METHOD'] = 'GET';
http_response_code(200);
$html = '<html><body><p>Blume</p><p>Baum</p><p>Blume</p></body></html>';
$prepare = function ($uri, $body) use ($translator, $path) {
    $html = $translator->translateSourcePage($body, 'en', get_site_url() . $path, 0, $uri, $confirm);
    return static function ($filter = null) use ($confirm, $html) {
        if ($confirm) $confirm($filter ? $filter($html) : $html, $html);
    };
};
$render = fn($uri, $body) => $prepare($uri, $body)();
$render('/en/other/', $html);
$render($path, str_replace('</body>', '', $html));
$_SERVER['HTTP_COOKIE'] = 'visitor=1';
$render($path, $html);
unset($_SERVER['HTTP_COOKIE']);
chainCheck(!str_contains($query(), 'chain_view='), 'Unconfirmed context');
$render($path, $html);
$arm($probe);
$entry = [$key, hash('sha256', 'Flower')];
$neighbor = hash('sha256', 'Baum');
chainCheck(str_contains($query(), 'chain_view=' . hash('sha256', json_encode([$nonce, [$entry, $entry]]))), 'Lost repeated occurrence');
chainCheck(str_contains($query(), 'chain_context=' . hash('sha256', json_encode([[$key, null, $neighbor], [$key, $neighbor, null]]))), 'Wrong neighbors');
chainCheck(!str_contains(TranslationChain::query($identity, '1'), 'chain_view='), 'Changed cursor');
chainCheck(!str_contains(TranslationChain::query('other', '0'), 'chain_view='), 'Changed identity');
$reader = fopen(__DIR__ . '/../includes/Support/TranslationBlocks.php', 'rb');
flock($reader, LOCK_SH);
$render($path, str_replace('<p>Baum</p>', '', $html));
fclose($reader);
chainCheck(!str_contains($query(), 'chain_view='), 'Conflicting render confirmed');
$arm(['nonce' => hash('sha256', 'next')] + $probe);
$render($path, str_replace('<body>', '<body><img alt="Blume">', $html));
chainCheck(!str_contains($query(), 'chain_view='), 'Unaccounted attribute');
$arm(['nonce' => hash('sha256', 'parallel')] + $probe);
$first = $prepare($path, $html);
$second = $prepare($path, $html);
chainCheck(!str_contains($query(), 'chain_view='), 'Aborted render confirmed');
$first();
$second(fn($html) => str_replace('Flower', 'Rose', $html));
chainCheck(!str_contains($query(), 'chain_view='), 'Changed output confirmed');
$arm(['nonce' => hash('sha256', 'copied')] + $probe);
$prepare($path, $html)(fn($html) => str_replace('</body>', '<p>Flower</p></body>', $html));
chainCheck(!str_contains($query(), 'chain_view='), 'Duplicate from a final filter accepted');
$arm(['nonce' => hash('sha256', 'disappeared')] + $probe);
$render($path, $html);
$render($path, '<html><body></body></html>');
chainCheck(!str_contains($query(), 'chain_view='), 'Missing group confirmed');
define('WP_ROCKET_VERSION', '3.24.2');
$arm(['nonce' => hash('sha256', 'direct')] + $probe);
foreach (['preview=1', 'nowprocket=0', 'nowprocket=1&preview=1', 'nowprocket=1&nowprocket=1', 'nowprocket=1'] as $queryString) {
    $_SERVER['QUERY_STRING'] = $queryString;
    $uri = $path . '?' . $queryString;
    $result = $translator->translateSourcePage($html, 'en', get_site_url() . $uri, 0, $uri, $confirmDirect);
    if ($confirmDirect) $confirmDirect($result, $result);
    chainCheck(str_contains($query(), 'chain_view=') === ($queryString === 'nowprocket=1'), 'Unexpected direct render eligibility');
}
echo "TranslationChainTest: OK\n";
