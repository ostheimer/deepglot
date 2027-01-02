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

    /** The exclusive lock without waiting. Release it with fclose(). @return resource|null */
    public static function acquire()
    {
        $handle = self::open();
        $busy = 0;
        if ($handle && flock($handle, LOCK_EX | LOCK_NB, $busy)) {
            if (get_option(self::FAILING, null) !== null) delete_option(self::FAILING);
            return $handle;
        }
        if ($handle) fclose($handle);
        // Another holder is normal operation. Only a refusal is a fault.
        if (!$busy) self::noteFailure();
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

    /** @return resource|false */
    private static function openFile(string $file, string $fallback)
    {
        if ($file !== '') {
            $handle = self::openShared($file);
            if ($handle) return $handle;
            // Others lock this file. Locking another one would let two writers in.
            clearstatcache(true, $file);
            if (file_exists($file)) return false;
        }
        return fopen(__DIR__ . '/' . $fallback, 'rb');
    }

    /** Writable if possible, and readable for every other system user. @return resource|false */
    private static function openShared(string $file)
    {
        // phpcs:ignore WordPress.PHP.NoSilencedErrors.Discouraged -- A folder without write access is expected.
        $handle = @fopen($file, 'c+b');
        if ($handle) {
            clearstatcache(true, $file);
            // A strict umask, for example on the command line, would shut out the web server.
            // phpcs:ignore WordPress.PHP.NoSilencedErrors.Discouraged, WordPress.WP.AlternativeFunctions.file_system_operations_chmod -- Only the owner may, others already can read.
            if (file_exists($file) && (fileperms($file) & 0644) !== 0644) @chmod($file, 0644);
            return $handle;
        }
        // A local disk also locks a file that is open for reading only.
        // phpcs:ignore WordPress.PHP.NoSilencedErrors.Discouraged -- See above.
        return @fopen($file, 'rb');
    }

    /**
     * Some mounted folders refuse every lock. Then the plugin file serves as
     * before. A separate file is probed, so that no held lock is touched, and
     * only a writable one decides: every request has to come to the same answer.
     */
    private static function refusesLocks(string $file): bool
    {
        static $answers = [];
        if (isset($answers[$file])) return $answers[$file];
        // phpcs:ignore WordPress.PHP.NoSilencedErrors.Discouraged -- See openShared().
        $probe = @fopen($file . '-probe', 'c+b');
        if (!$probe) return false;
        $busy = 0;
        $refused = !flock($probe, LOCK_EX | LOCK_NB, $busy) && !$busy;
        fclose($probe);
        return $answers[$file] = $refused;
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
        if (function_exists('apply_filters')) $file = (string) apply_filters('deepglot_writer_lock_file', $file);
        return $file !== '' && self::refusesLocks($file) ? '' : $file;
    }
}
