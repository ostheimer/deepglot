<?php
/**
 * Issue #513: WP Rocket stores no page while the position is lost, also if its
 * copy is lost with it. A site that never had a group stores its pages as before.
 */

use Deepglot\Api\Client;
use Deepglot\Support\TranslationBlocks;
use Deepglot\Support\TranslationCache;

require_once __DIR__ . '/../includes/Autoloader.php';
(new Deepglot\Autoloader(__DIR__ . '/../includes'))->register();

define('DAY_IN_SECONDS', 86400);
define('WP_ROCKET_CACHE_PATH', __DIR__ . '/no-cache-directory/');
const CURSOR = 'deepglot_url_cache_invalidation_cursor';
$rows = $filters = [];
function get_option($key, $default = false) { return $GLOBALS['rows'][$key] ?? $default; }
function untrailingslashit($value) { return rtrim($value, '/'); }
function get_site_url() { return 'https://example.invalid'; }
function get_transient($key) { return false; }
function maybe_unserialize($value) { return $value; }
function add_filter($hook, $callback, $priority) { $GLOBALS['filters'][$hook] = $callback; }
function checkRocket($ok, $message) { if (!$ok) throw new RuntimeException($message); }
$wpdb = new class {
    public $options = 'test_options';
    public $last_error = '';
    public $unreadable = null;
    public function prepare($sql, $key) { return $key; }
    public function get_var($key)
    {
        $this->last_error = $key === $this->unreadable ? 'gone away' : '';
        return $this->last_error ? null : ($GLOBALS['rows'][$key] ?? null);
    }
};

// The page is rendered while there is no position. The real filter decides when it is finished.
(new TranslationCache())->getMany(['Neutraler Absatz.'], 'de', 'en');
$guard = $filters['do_rocket_generate_caching_files'];
$record = ['identity' => 'fixture', 'cursor' => '3'];
foreach ([
    'a position exists by now' => [CURSOR => $record],
    'the position is lost, its copy is not' => [TranslationBlocks::COPY => $record],
    'both are lost, the site had a group' => [Client::BLOCK_OWNER => 'fixture'],
    'both are lost during the first switch' => [Client::BLOCK_OWNER => 'switching'],
] as $what => $rows) checkRocket($guard(true) === false, "Rocket stored a page although $what");
$rows = [];
foreach ([CURSOR, TranslationBlocks::COPY, Client::BLOCK_OWNER] as $name) {
    $wpdb->unreadable = $name;
    checkRocket($guard(true) === false, "Rocket stored a page although $name could not be read");
}
$wpdb->unreadable = null;
checkRocket($guard(false) === false, 'The guard changed a prior decision');
checkRocket($guard(true) === true, 'A site without any group no longer stores its pages');

echo "RocketWithoutPositionTest: OK\n";
