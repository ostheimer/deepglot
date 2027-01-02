<?php

use Deepglot\Support\TranslationBlocks;
use Deepglot\Support\WriterLock;

require_once __DIR__ . '/../includes/Autoloader.php';
(new Deepglot\Autoloader(__DIR__ . '/../includes'))->register();

function get_option($key, $default = false) { return $GLOBALS['opts'][$key] ?? $default; }
function update_option($key, $value, $autoload = false) { $GLOBALS['opts'][$key] = $value; return true; }
function delete_option($key) { unset($GLOBALS['opts'][$key]); return true; }
function wp_upload_dir($time = null, $create = true) { return ['basedir' => $GLOBALS['uploads']]; }
function wp_mkdir_p($directory) { return is_dir($directory) || mkdir($directory, 0777, true); }
function apply_filters($hook, $value) {
    return $hook === 'deepglot_writer_lock_file' && $GLOBALS['lockFile'] !== null ? $GLOBALS['lockFile'] : $value;
}
function current_user_can($capability) { return true; }
function __($text, $domain = null) { return $text; }
function esc_html($text) { return htmlspecialchars($text); }
function esc_html_e($text, $domain = null) { echo esc_html($text); }
function wp_date($format, $time) { return 'at-' . $time; }
function checkLock($ok, $message) { if (!$ok) throw new RuntimeException($message); }

/** Locks like NFS: an exclusive lock only on a file opened for writing. */
final class NfsLikeFile
{
    public $context;
    public static bool $refuseAll = false;
    private bool $writable = false;
    public function stream_open($path, $mode): bool { $this->writable = strpbrk($mode, '+wacx') !== false; return true; }
    public function stream_lock($operation): bool
    {
        return !(($operation & ~LOCK_NB) === LOCK_EX && (!$this->writable || self::$refuseAll));
    }
    public function stream_close(): void {}
}
stream_wrapper_register('nfslike', NfsLikeFile::class);

$uploads = $folder = sys_get_temp_dir() . '/deepglot-lock-' . bin2hex(random_bytes(6));
$opts = [];
$lockFile = null;
$ran = 0;
$apply = static function () use (&$ran) { $ran++; return true; };

// The lock has its own file, opened for writing, in a folder that may not exist yet.
checkLock(TranslationBlocks::withWriter($apply) && $ran === 1, 'A free lock must admit the writer');
checkLock(is_file($uploads . '/deepglot-writer.lock'), 'The lock must use its own file');

// A second holder keeps the writer out, and the next attempt gets through.
$other = WriterLock::open();
flock($other, LOCK_EX);
checkLock(!TranslationBlocks::withWriter($apply) && $ran === 1, 'A held lock must refuse the writer');
fclose($other);
checkLock(TranslationBlocks::withWriter($apply) && $ran === 2, 'A released lock must admit the writer again');
checkLock(!isset($opts[WriterLock::FAILING]), 'A success must clear the recorded refusal');

// A request that holds the shared lock for page storage can still write its chain probe.
$reader = WriterLock::open();
flock($reader, LOCK_SH);
$probe = WriterLock::openForChainProbe();
checkLock(flock($probe, LOCK_EX | LOCK_NB), 'The chain probe must not wait for the page storage lock');
fclose($probe);
fclose($reader);

// NFS: granted, because the file is opened for writing.
$lockFile = 'nfslike://lock';
checkLock(TranslationBlocks::withWriter($apply) && $ran === 3, 'NFS must grant the lock');

// A lock that is refused for good is reported, a busy moment is not.
NfsLikeFile::$refuseAll = true;
checkLock(!TranslationBlocks::withWriter($apply) && $ran === 3, 'A refused lock must not write');
checkLock(isset($opts[WriterLock::FAILING]) && WriterLock::blockedSince() === null, 'One refusal is not a fault');
$since = time() - WriterLock::BLOCKED_AFTER;
$opts[WriterLock::FAILING] = ['since' => $since, 'last' => $since];
checkLock(WriterLock::blockedSince() === null, 'Two attempts far apart are needed');
checkLock(!TranslationBlocks::withWriter($apply) && WriterLock::blockedSince() === $since, 'A lasting refusal must be visible');
$notice = static function (): string {
    $page = (new ReflectionClass(Deepglot\Admin\SettingsPage::class))->newInstanceWithoutConstructor();
    ob_start();
    $page->maybeRenderBlockedLockNotice();
    return (string) ob_get_clean();
};
checkLock(str_contains($notice(), 'Since at-' . $since),
    'The settings must name the fault and since when');
NfsLikeFile::$refuseAll = false;
checkLock(TranslationBlocks::withWriter($apply) && $ran === 4 && WriterLock::blockedSince() === null,
    'The writer must resume once the lock is granted');
checkLock($notice() === '', 'The notice must go away with the fault');

// Offloaded uploads and a missing folder function fall back to the plugin file.
$lockFile = null;
$uploads = 's3://bucket/uploads';
$handle = WriterLock::open();
checkLock(str_ends_with((string) stream_get_meta_data($handle)['uri'], 'TranslationBlocks.php'), 'Fallback expected');
fclose($handle);

unlink($folder . '/deepglot-writer.lock');
unlink($folder . '/deepglot-writer.lock-chain');
rmdir($folder);
echo "WriterLockTest: OK\n";
