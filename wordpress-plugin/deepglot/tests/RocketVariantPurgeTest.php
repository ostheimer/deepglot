<?php
/** Issue #446: every stored copy of one page goes together, and nothing else. Layout of WP Rocket 3.24.5. */

use Deepglot\Config\Options;
use Deepglot\Support\TranslationPageCache;

require_once __DIR__ . '/../includes/Autoloader.php';
(new Deepglot\Autoloader(__DIR__ . '/../includes'))->register();

define('WP_ROCKET_CACHE_PATH', realpath(sys_get_temp_dir()) . '/dg-variants-' . bin2hex(random_bytes(6)) . '/');
define('WP_ROCKET_CONFIG_PATH', rtrim(WP_ROCKET_CACHE_PATH, '/') . '-config/');
function get_user_by($field, $login) { return in_array($login, $GLOBALS['accounts'], true) ? (object) [] : false; }
function get_site_url() { return $GLOBALS['siteUrl'] ?? 'https://example.invalid'; }
function apply_filters($hook, $value) { return $hook === 'rocket_url_no_dots' ? !empty($GLOBALS['noDots']) : $value; }
function do_action($hook, $url = null) {}
function wp_delete_file_from_directory($file, $dir) {
    return empty($GLOBALS['failDelete']) && dirname($file) === $dir && unlink($file);
}
function checkVariant($ok, $message) { if (!$ok) throw new RuntimeException($message); }

$config = new class extends Options {
    public function getSourceLanguage(): string { return 'de'; }
    public function getTargetLanguages(): array { return ['en']; }
    public function getRoutingMode(): string { return 'SUBDIRECTORY'; }
    public function getDomainMappings(): array { return []; }
    public function getUrlSlugMappings(): array { return []; }
};
$purge = static fn(string $path): bool => (new TranslationPageCache($config))->purge(['en' => [$path]], true);
$write = static function (array $names): void {
    foreach ($names as $name) {
        $file = WP_ROCKET_CACHE_PATH . $name;
        if (!is_dir(dirname($file))) mkdir(dirname($file), 0700, true);
        file_put_contents($file, 'Before');
        touch($file, time() - 60);
    }
};
$left = static fn(array $names): array => array_values(array_filter(
    $names, static fn($name) => is_file(WP_ROCKET_CACHE_PATH . $name)
));
$clean = static function () {
    foreach ([WP_ROCKET_CACHE_PATH, WP_ROCKET_CONFIG_PATH] as $path) exec('rm -rf ' . escapeshellarg(rtrim($path, '/')));
    clearstatcache();
};

$accounts = ['ann@b.test', 'eva-maria.m', 'sibling.invalid-bob'];
$configure = static function (array $hosts): void {
    if (!is_dir(WP_ROCKET_CONFIG_PATH)) mkdir(WP_ROCKET_CONFIG_PATH, 0700, true);
    foreach ($hosts as $host => $secret) {
        file_put_contents(WP_ROCKET_CONFIG_PATH . $host . '.php', "<?php\n\$rocket_secret_cache_key = '$secret';\n");
    }
};

try {
    checkVariant($purge('/en/flowers/'), 'Without any Rocket cache there is nothing to refuse');
    $configure(['example.invalid' => '5f1c', 'other.invalid' => '77aa']);
    $own = [];
    foreach (['example.invalid', 'example.invalid-loggedin-5f1c', 'example.invalid-ann%40b.test-5f1c',
        'example.invalid-eva-maria.m-5f1c'] as $tree) {
        foreach (['', '/#lang=en', '#lang=en', '/#lang=en&s=a%2fb'] as $query) {
            foreach (['index.html', 'index-https.html_gzip', 'index-mobile-https-webp.html', 'index-https-de.html'] as $file) {
                $own[] = $tree . '/en/flowers' . $query . '/' . $file;
            }
        }
    }
    $other = [
        'example.invalid/en/flowers/roses/index-https.html', 'example.invalid/en/flowers/%23lang=en/index.html',
        'example.invalid/en/flowers/roses/#lang=en/index.html', 'example.invalid/en/flowers-old/index.html',
        'example.invalid/en/flowers-old#lang=en/index.html', 'example.invalid/en/index.html',
        'example.invalid/en/#lang=en/index.html', 'example.invalid/flowers/index.html',
        'example.invalid-loggedin-5f1c/en/roses/index.html', 'other.invalid/en/flowers/index.html',
        'example.invalid/en/flowers/note.txt',
        // Other hosts and installations with the same beginning, also with accounts.
        'example.invalid-sibling.invalid/en/flowers/index.html',
        'example.invalid-sibling.invalid/en/flowers/#lang=en/index-https.html_gzip',
        'example.invalid-sibling.invalid/en/flowers/roses/index.html',
        'example.invalid-sibling.invalid/flowers/index.html',
        'example.invalid-sibling.invalid-loggedin-77aa/en/flowers/index.html',
        'example.invalid-sibling.invalid-bob-77aa/en/flowers/index.html',
        // The secret was replaced: Rocket cannot serve this copy any more.
        'example.invalid-ann%40b.test-0000/en/flowers/index.html',
    ];
    $write([...$own, ...$other]);
    checkVariant($purge('/en/flowers/'), 'Complete purge refused');
    checkVariant($left($own) === [], 'An old copy stayed reachable: ' . implode(', ', $left($own)));
    checkVariant($left($other) === $other, 'An unrelated page was removed');

    // One installation can serve both hosts with one secret.
    $configure(['example.invalid-sibling.invalid' => '5f1c']);
    $shared = ['example.invalid-sibling.invalid-loggedin-5f1c/en/flowers/index.html',
        'example.invalid-sibling.invalid-ann%40b.test-5f1c/en/flowers/index.html'];
    $write($shared);
    checkVariant($purge('/en/flowers/') && $left($shared) === $shared, 'A neighbouring host lost its user copy');
    // Two accounts fit this name. Keep the file, but do not confirm.
    $accounts[] = 'bob';
    $unclear = ['example.invalid-sibling.invalid-bob-5f1c/en/flowers/index.html'];
    $write($unclear);
    checkVariant(!$purge('/en/flowers/') && $left($unclear) === $unclear, 'Ambiguous tree removed or acknowledged');
    checkVariant($purge('/en/roses/'), 'An ambiguous tree must only affect the page it holds');
    unlink(WP_ROCKET_CACHE_PATH . $unclear[0]);
    $write(['example.invalid-loggedin-5f1c/en/roses/index.html']);

    // The language homepage has every article as a descendant.
    checkVariant($purge('/en/') && $left($other) === array_values(array_diff($other,
        ['example.invalid/en/index.html', 'example.invalid/en/#lang=en/index.html'])), 'Homepage purge not exact');

    // Anything that cannot be checked keeps the switch unacknowledged.
    $clean();
    $variant = 'example.invalid/en/flowers/#lang=en/index.html';
    $write([$variant]);
    $failDelete = true;
    checkVariant(!$purge('/en/flowers/'), 'Acknowledged with an undeletable variant');
    $failDelete = false;
    checkVariant($purge('/en/flowers/') && $left([$variant]) === [], 'Retry failed');
    $write(['elsewhere/index.html']);
    rmdir(WP_ROCKET_CACHE_PATH . dirname($variant));
    symlink(WP_ROCKET_CACHE_PATH . 'elsewhere', WP_ROCKET_CACHE_PATH . dirname($variant));
    checkVariant(!$purge('/en/flowers/') && $left(['elsewhere/index.html']), 'A linked variant was followed or ignored');
    unlink(WP_ROCKET_CACHE_PATH . dirname($variant));

    // A linked host tree is a normal setup and has to be cleaned too.
    rename(WP_ROCKET_CACHE_PATH . 'example.invalid', WP_ROCKET_CACHE_PATH . 'memory');
    symlink(WP_ROCKET_CACHE_PATH . 'memory', WP_ROCKET_CACHE_PATH . 'example.invalid');
    $write([$variant]);
    checkVariant($purge('/en/flowers/') && $left([$variant]) === [], 'Linked host tree kept an old copy');

    // Every spelling of the same address is stored on its own.
    $clean();
    $spellings = ['example.invalid/en/%67arden/flowers/index.html', 'example.invalid/en/garden/%66lowers/#lang=en/index.html',
        'example.invalid/%65n/garden/flowers#lang=en/index.html', 'example.invalid/en/garden/flowers/index.html',
        'example.invalid/en/garden/Flowers/#lang=en/index.html', 'example.invalid/en/%47arden/flowers/index.html'];
    $near = ['example.invalid/en/%67arden/flowers/roses/index.html', 'example.invalid/en/%67ardens/flowers/index.html',
        'example.invalid/en/garden%23x/flowers/index.html'];
    $write([...$spellings, ...$near]);
    checkVariant($purge('/en/garden/flowers/') && $left($spellings) === [] && $left($near) === $near, 'Spelling missed or too wide');

    // Rocket keeps one configuration per directory of a multisite.
    $clean();
    $configure(['example.invalid.shop' => '5f1c']);
    $user = ['example.invalid-loggedin-5f1c/en/flowers/index.html'];
    $write($user);
    checkVariant($purge('/en/flowers/') && $left($user) === [], 'Configuration of a directory ignored');

    // A neighbour with its own secret can never own a tree with this one.
    $clean();
    $configure(['example.invalid' => '5f1c', 'example.invalid-sibling.invalid' => '77aa']);
    $write($unclear);
    checkVariant($purge('/en/flowers/') && $left($unclear) === [], 'A neighbour with another secret prevented the receipt');

    // While Rocket rewrites its file, user copies cannot be recognised.
    $write($user);
    file_put_contents(WP_ROCKET_CONFIG_PATH . 'example.invalid.php', "<?php\n\$rocket_sec");
    checkVariant(!$purge('/en/flowers/') && $left($user) === $user, 'Acknowledged without the secret');
    $configure(['example.invalid' => '5f1c']);
    checkVariant($purge('/en/flowers/'), 'Retry failed');

    // Nothing may write the secret into a log, even if a directory is unreadable.
    $write($user);
    $directory = dirname(WP_ROCKET_CACHE_PATH . $user[0]);
    $messages = [];
    set_error_handler(static function ($level, $message) use (&$messages) {
        if (error_reporting() & $level) $messages[] = $message;
        return true;
    });
    foreach ([$directory, dirname($directory), WP_ROCKET_CONFIG_PATH . 'example.invalid.php'] as $unreadable) {
        $mode = fileperms($unreadable) & 0777;
        chmod($unreadable, 0);
        if (!is_readable($unreadable)) checkVariant(!$purge('/en/flowers/'), 'Acknowledged with an unreadable path');
        chmod($unreadable, $mode);
    }
    restore_error_handler();
    checkVariant($messages === [], 'A warning reveals the path of a user copy');

    // Optional folder names without dots.
    $noDots = true;
    $dotless = ['example_invalid/en/flowers/index.html', 'example_invalid-loggedin-5f1c/en/flowers/index.html'];
    $write([...$dotless, 'example_invalid-sibling_invalid/en/flowers/index.html']);
    checkVariant($purge('/en/flowers/') && $left($dotless) === []
        && $left(['example_invalid-sibling_invalid/en/flowers/index.html']), 'Folder names without dots');
    $configure(['example.invalid-sibling.invalid' => '5f1c']);
    $shared = ['example_invalid-sibling_invalid-ann%40b.test-5f1c/en/flowers/index.html'];
    $write($shared);
    checkVariant($purge('/en/flowers/') && $left($shared) === $shared, 'Neighbour without dots lost its user copy');
    $noDots = false;

    // A language on its own host stores the page without the language prefix.
    $clean();
    $mapped = new class extends Options {
        public function getSourceLanguage(): string { return 'de'; }
        public function getTargetLanguages(): array { return ['en']; }
        public function getRoutingMode(): string { return 'SUBDOMAIN'; }
        public function getDomainMappings(): array { return ['en' => 'en.example.invalid']; }
        public function getUrlSlugMappings(): array { return []; }
    };
    $write(['en.example.invalid/flowers/index.html', 'example.invalid/flowers/index.html']);
    checkVariant((new TranslationPageCache($mapped))->purge(['en' => ['/en/flowers/']], true)
        && $left(['en.example.invalid/flowers/index.html', 'example.invalid/flowers/index.html'])
        === ['example.invalid/flowers/index.html'], 'Own language host');

    // A host that cannot name a directory must not be acknowledged.
    $siteUrl = 'https://[::1]';
    checkVariant(!$purge('/en/flowers/'), 'Unnameable host acknowledged');
    unset($siteUrl);

    // One wait covers all pages, also with timestamps ahead of this clock.
    $pages = [];
    foreach (['a', 'b', 'c', 'd'] as $slug) {
        $write(["example.invalid/en/$slug/index.html"]);
        touch(WP_ROCKET_CACHE_PATH . "example.invalid/en/$slug/index.html", time() + 3600);
        $pages[] = "/en/$slug/";
    }
    $start = microtime(true);
    checkVariant((new TranslationPageCache($config))->purge(['en' => $pages]) && microtime(true) - $start < 4,
        'The wait must not grow with the number of pages');
} finally {
    $clean();
}
echo "RocketVariantPurgeTest: OK\n";
