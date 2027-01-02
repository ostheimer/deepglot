<?php

namespace Deepglot\Support;

/**
 * The file lock that serializes writers and keeps page storage away from a
 * running switch.
 *
 * NFS grants an exclusive lock only on a file opened for writing, so each lock
 * has its own file in the uploads folder. A plugin file is often read-only for
 * the web server and is only the last resort.
 *
 * Chain probes lock separately: a request that holds the shared lock for page
 * storage would otherwise wait for itself.
 */
final class WriterLock
{
    public const FAILING = 'deepglot_writer_lock_failing';
    /** Refusals over this long without one success are no longer a busy moment. */
    public const BLOCKED_AFTER = 900;
    private const FILE = 'deepglot-writer.lock';

    /** Every holder must use this, or two of them would lock different files. @return resource|false */
    public static function open()
    {
        return self::openFile(self::file(), 'TranslationBlocks.php');
    }

    /** @return resource|false */
    public static function openForChainProbe()
    {
        $file = self::file();
        return self::openFile($file === '' ? '' : $file . '-chain', 'TranslationChain.php');
    }

    /** @return resource|false */
    private static function openFile(string $file, string $fallback)
    {
        if ($file !== '') {
            // Another system user may have created it. A local disk then locks it read-only too.
            // phpcs:ignore WordPress.PHP.NoSilencedErrors.Discouraged -- A folder without write access is expected.
            $handle = @fopen($file, 'c+b') ?: @fopen($file, 'rb');
            if ($handle) return $handle;
        }
        return fopen(__DIR__ . '/' . $fallback, 'rb');
    }

    /** The exclusive lock without waiting. Release it with fclose(). @return resource|null */
    public static function acquire()
    {
        $handle = self::open();
        if ($handle && flock($handle, LOCK_EX | LOCK_NB)) {
            if (get_option(self::FAILING, null) !== null) delete_option(self::FAILING);
            return $handle;
        }
        if ($handle) fclose($handle);
        self::noteFailure();
        return null;
    }

    /** Since when writers get no lock, or null while this looks like normal operation. */
    public static function blockedSince(): ?int
    {
        $failing = get_option(self::FAILING, null);
        return is_array($failing) && isset($failing['since'], $failing['last'])
            && $failing['last'] - $failing['since'] >= self::BLOCKED_AFTER ? (int) $failing['since'] : null;
    }

    private static function noteFailure(): void
    {
        $now = time();
        $failing = get_option(self::FAILING, null);
        if (!is_array($failing) || !isset($failing['since'], $failing['last'])) {
            update_option(self::FAILING, ['since' => $now, 'last' => $now], false);
        } elseif ($now - $failing['last'] >= 60) {
            update_option(self::FAILING, ['last' => $now] + $failing, false);
        }
    }

    private static function file(): string
    {
        $file = '';
        if (function_exists('wp_upload_dir')) {
            $directory = (string) (wp_upload_dir(null, false)['basedir'] ?? '');
            // Stream wrappers, for example offloaded uploads, offer no file locks.
            if ($directory !== '' && !str_contains($directory, '://')
                && (is_dir($directory) || (function_exists('wp_mkdir_p') && wp_mkdir_p($directory)))) {
                $file = rtrim($directory, '/\\') . '/' . self::FILE;
            }
        }
        return (string) (function_exists('apply_filters') ? apply_filters('deepglot_writer_lock_file', $file) : $file);
    }
}
