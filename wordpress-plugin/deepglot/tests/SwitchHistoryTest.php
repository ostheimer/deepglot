<?php
/** Issue #446: the memory of past switches stays bounded and never stops later corrections. */

namespace Deepglot\Support {
    // Lets the test move the clock instead of waiting for a month.
    function time() { return \time() + ($GLOBALS['ahead'] ?? 0); }
}

namespace {

use Deepglot\Api\Client;
use Deepglot\Config\Options;
use Deepglot\Support\TranslationBlocks;
use Deepglot\Support\TranslationCache;

require_once __DIR__ . '/../includes/Autoloader.php';
(new Deepglot\Autoloader(__DIR__ . '/../includes'))->register();

define('DAY_IN_SECONDS', 86400);
const CURSOR = 'deepglot_url_cache_invalidation_cursor';
const COPY = 'deepglot_switch_tokens';
function get_option($key, $default = false) { return $GLOBALS['opts'][$key] ?? $default; }
function update_option($key, $value, $autoload = false) { $GLOBALS['opts'][$key] = $value; return true; }
function get_transient($key) {
    [$value, $until] = $GLOBALS['values'][$key] ?? [false, PHP_INT_MAX];
    return $until > \Deepglot\Support\time() ? $value : false;
}
function set_transient($key, $value, $ttl) {
    $GLOBALS['values'][$key] = [$value, \Deepglot\Support\time() + $ttl];
    return true;
}
function delete_transient($key) { unset($GLOBALS['values'][$key]); return true; }
function untrailingslashit($value) { return rtrim($value, '/'); }
function apply_filters($hook, $value) { return $value; }
function checkHistory($ok, $message) { if (!$ok) throw new RuntimeException($message); }

$config = new Options();
$identity = Client::configurationIdentityFor('fixture', 'https://example.invalid');
$start = static function () use ($identity) {
    $GLOBALS['ahead'] = 0;
    $GLOBALS['values'] = [];
    $GLOBALS['opts'] = [Options::OPTION_KEY => ['api_key' => 'fixture', 'api_base_url' => 'https://example.invalid'],
        Client::BLOCK_OWNER => $identity];
};
/** One complete switch of these texts. Groups that were taken over before stay visible unless $only is set. */
$switch = static function (array $texts, bool $only = false) use ($config, $identity): bool {
    $prior = get_option(CURSOR, []);
    $digests = array_map(static fn($text) => sha1('de|en|' . $text), $texts);
    $blocks = array_fill_keys($digests, true) + ($only || !$prior ? [] : TranslationBlocks::values($prior));
    $visible = ['identity' => $identity, 'cursor' => $prior['cursor'] ?? '0', 'blocks' => $blocks, 'blockEpoch' => 0];
    $finished = ['cursor' => (string) ($visible['cursor'] + 1)] + $visible;
    return TranslationBlocks::publish($prior, $visible, $finished, $config, [], $digests)
        && get_option(CURSOR)['cursor'] === $finished['cursor'];
};
$texts = static fn(int $from, int $count): array => array_map(static fn($i) => "Text $i", range($from, $from + $count - 1));
$loseGroups = static function () {
    $GLOBALS['opts'][CURSOR]['blocks'] = ['pages' => array_fill_keys(
        str_split('0123456789abcdef'), ['slot' => 0, 'count' => 1, 'hash' => 'damaged'])];
};
$size = static fn(string $option): int => strlen(serialize(get_option($option)));

// More distinct texts than the previous format could ever hold.
$start();
$late = new TranslationCache();
$late->getMany(['Text 5', 'Nachbar'], 'de', 'en');
for ($i = 0; $i < 40000; $i += 1000) checkHistory($switch($texts($i, 1000)), "Switch refused after $i texts");
checkHistory($switch(['Text 5']), 'A repeated switch was refused');
checkHistory($size(CURSOR) < 512 * 1024 && $size(COPY) < 512 * 1024, 'The record grows without a bound');
$loseGroups();
$late->set('Text 5', 'de', 'en', 'old value');
checkHistory((new TranslationCache())->get('Text 5', 'de', 'en') === null, 'Late value read after many switches');
$late->set('Nachbar', 'de', 'en', 'Neighbor');
checkHistory((new TranslationCache())->get('Nachbar', 'de', 'en') === 'Neighbor', 'Unrelated value lost');

// Texts that are switched back and forth need a new token every time.
$start();
$writers = [];
for ($i = 0; $i < 4; $i++) {
    $writers[] = $writer = new TranslationCache();
    $writer->getMany(['Rose'], 'de', 'en');
    checkHistory($switch(['Rose']), 'Repeated switch failed');
}
$loseGroups();
foreach ($writers as $writer) {
    $writer->set('Rose', 'de', 'en', 'old value');
    checkHistory((new TranslationCache())->get('Rose', 'de', 'en') === null, 'A value from before a later switch was read');
}

// Groups of an older plugin version get their token with the next switch.
$start();
$opts[CURSOR] = ['identity' => $identity, 'cursor' => '3', 'blockEpoch' => 0, 'blocks' => [sha1('de|en|Mohn') => true]];
$writer = new TranslationCache();
$writer->getMany(['Tulpe'], 'de', 'en');
$loseGroups();
$writer->set('Mohn', 'de', 'en', 'old value');
$opts[CURSOR]['blocks'] = [sha1('de|en|Mohn') => true];
checkHistory($switch(['Tulpe']), 'Upgrade failed');
$loseGroups();
checkHistory((new TranslationCache())->get('Mohn', 'de', 'en') === null, 'Older group revealed an old value');
// An older version may rewrite the selection without the list, but with groups.
unset($opts[CURSOR]['fence']);
checkHistory((new TranslationCache())->get('Mohn', 'de', 'en') === null, 'The second copy was ignored');

// A switch is forgotten only after every earlier value has expired.
$start();
$writer = new TranslationCache();
$writer->getMany(['Rose', 'Tulpe'], 'de', 'en');
checkHistory($switch(['Rose']), 'Switch failed');
$ahead = 86400;
$loseGroups();
$writer->set('Rose', 'de', 'en', 'old value');
$opts[CURSOR]['blocks'] = [];
$ahead = 30 * 86400;
checkHistory($switch(['Tulpe'], true), 'Switch failed');
$loseGroups();
checkHistory((new TranslationCache())->get('Rose', 'de', 'en') === null, 'Forgotten while an old value still existed');
$ahead = 33 * 86400;
$opts[CURSOR]['blocks'] = [];
checkHistory($switch(['Mohn'], true) && $size(CURSOR) < 500, 'Expired switches were kept');
$loseGroups();
checkHistory((new TranslationCache())->get('Rose', 'de', 'en') === null, 'An expired value came back');

// Far too many switches within that time: slower, but neither stopped nor wrong.
$start();
$writer = new TranslationCache();
$writer->getMany(['Text 1', 'Nachbar', 'Nachbar fr'], 'de', 'en');
$writer->set('Nachbar fr', 'de', 'fr', 'Voisin');
for ($i = 0; $i < 100000; $i += 5000) checkHistory($switch($texts($i, 5000), true), "Overflow stopped the feed at $i");
checkHistory($size(CURSOR) < 1024 * 1024 && $size(COPY) <= 384 * 1024, 'Overflow is not bounded');
$loseGroups();
$writer->set('Text 1', 'de', 'en', 'old value');
checkHistory((new TranslationCache())->get('Text 1', 'de', 'en') === null, 'Overflow revealed an old value');
checkHistory((new TranslationCache())->get('Nachbar fr', 'de', 'fr') === 'Voisin', 'Overflow touched another language');
$fresh = new TranslationCache();
checkHistory($fresh->set('Nachbar', 'de', 'en', 'Neighbor')
    && (new TranslationCache())->get('Nachbar', 'de', 'en') === 'Neighbor', 'New values are not reusable');

// Removing the last grouped text must not turn a long list into an empty page set.
$start();
for ($i = 0; $i < 60000; $i += 20000) checkHistory($switch($texts($i, 20000), true), 'Long list refused');
$prior = $opts[CURSOR];
$empty = ['blocks' => [], 'cursor' => '9'] + $prior;
checkHistory(TranslationBlocks::publish($prior, $empty, $empty, $config, []) && $opts[CURSOR]['blocks'] === [],
    'Empty groups were stored as pages');

echo "SwitchHistoryTest: OK\n";
}
