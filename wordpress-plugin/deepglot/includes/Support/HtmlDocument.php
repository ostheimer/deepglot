<?php

namespace Deepglot\Support;

/**
 * The single load/save gateway for every DOMDocument round-trip in the plugin.
 *
 * Why this class exists (issue #223):
 * PHP's DOMDocument::saveHTML() picks its output encoding by asking libxml for
 * the document's meta encoding. libxml only understands the CLASSIC form
 *
 *     <meta http-equiv="Content-Type" content="text/html; charset=utf-8">
 *
 * WordPress emits the HTML5 short form `<meta charset="UTF-8">`, which libxml
 * 2.9 does NOT recognise. With no encoding it can read, libxml falls back to
 * its "HTML" output handler, which escapes every non-ASCII character as an HTML
 * entity. In text nodes that is harmless (browsers decode entities), but inside
 * <style> and <script> it is corruption — CSS and JS have no HTML entities, so
 * `content: "🇩🇪"` shipped as the literal text `content: "&#127465;&#127466;"`
 * and broke the language-switcher flags.
 *
 * The `<?xml encoding="UTF-8">` prefix only steers INPUT parsing; it has no
 * effect on output. Setting $doc->encoding after loadHTML() does not help
 * either. The only lever is the meta tag libxml actually reads, so load()
 * injects one and save() takes it back out.
 *
 * The pipeline round-trips a page TWICE (HtmlTranslator, then OutputBuffer for
 * links + hreflang), and entities inside raw-text elements never decode on
 * re-parse — so a half-fix cannot heal a document. Both serializers must go
 * through this class; that is why it is one shared helper and not a private
 * method copied into each.
 */
class HtmlDocument
{
    /**
     * Marks the meta tag we inject so save() can strip exactly the tag we
     * added and never one the page author wrote.
     */
    private const MARKER_ATTRIBUTE = 'data-deepglot-charset';

    /** @var \WeakMap<\DOMDocument, array<string, string>>|null Bodies that DOMText cannot represent. */
    private static ?\WeakMap $opaque = null;

    private const LIBXML_FLAGS = LIBXML_HTML_NOIMPLIED | LIBXML_HTML_NODEFDTD | LIBXML_NOWARNING | LIBXML_NOERROR;

    /**
     * Parses $html and installs the encoding meta that makes saveHTML() emit
     * raw UTF-8 for the whole document.
     */
    public static function load(string $html, ?bool &$protected = null): \DOMDocument
    {
        return self::parse($html, true, $protected);
    }

    /** Read-only reference for translation key eligibility. Never render this DOM. */
    public static function previousTranslationSource(string $html): \DOMDocument
    {
        return self::parse($html, false, $unused);
    }

    private static function parse(string $html, bool $protect, ?bool &$protected): \DOMDocument
    {
        $doc = new \DOMDocument('1.0', 'UTF-8');

        libxml_use_internal_errors(true);

        $wrapper = 'dg-heading-' . bin2hex(random_bytes(8));
        $bodies = [];
        if ($protect) {
            $html = self::protectRawText($html, $wrapper, $bodies);
        }
        $protected = $bodies !== [];
        $html = self::groupHeadingParagraphs($html, $wrapper);

        // The xml prefix steers INPUT parsing (kept for the fragment case,
        // which carries no meta of its own).
        $doc->loadHTML('<?xml encoding="UTF-8">' . $html, self::LIBXML_FLAGS);

        libxml_clear_errors();

        // Drop just our input hint, never a matching literal in JS or CSS.
        foreach ($doc->childNodes as $child) {
            if ($child instanceof \DOMProcessingInstruction && $child->target === 'xml') {
                $doc->removeChild($child);
                break;
            }
        }

        // Restore before collecting translations: JSON-LD needs its real text
        // node. Assigning data avoids a second parse (including entity decoding).
        if ($bodies) {
            $legacyEncoding = !in_array(strtolower((string) $doc->encoding), ['', 'utf-8', 'utf8'], true);
            foreach (['script', 'style'] as $name) {
                foreach ($doc->getElementsByTagName($name) as $element) {
                    $node = $element->firstChild;
                    if ($node instanceof \DOMText && isset($bodies[$node->data])) {
                        $body = $bodies[$node->data];
                        // Invalid UTF-8 or an embedded NUL can truncate the
                        // serializer. Keep these bytes out of libxml entirely.
                        // A legacy serializer would also transcode a valid
                        // UTF-8 byte sequence a second time.
                        if ($legacyEncoding && function_exists('mb_convert_encoding') && !str_contains($body, "\0")
                            && strtolower(trim($element->getAttribute('type'))) === 'application/ld+json') {
                            // Structured data must still be readable by the
                            // translator. Mirror the document's input codec.
                            try {
                                $node->data = mb_convert_encoding($body, 'UTF-8', $doc->encoding);
                                continue;
                            } catch (\ValueError $unsupportedEncoding) {
                                // Preserve opaque bytes if mbstring cannot decode the declaration.
                            }
                        }
                        if ($legacyEncoding || str_contains($body, "\0") || preg_match('//u', $body) !== 1) {
                            self::$opaque ??= new \WeakMap();
                            self::$opaque[$doc] ??= [];
                            self::$opaque[$doc][$node->data] = $body;
                        } else {
                            $node->data = $body;
                        }
                    }
                }
            }
        }

        foreach (iterator_to_array($doc->getElementsByTagName($wrapper)) as $group) {
            $parent = $group->parentNode;
            while ($group->firstChild !== null) {
                $parent->insertBefore($group->firstChild, $group);
            }
            $parent->removeChild($group);
        }

        if (!self::declaresConflictingCharset($doc)) {
            self::injectEncodingMeta($doc);
        }

        return $doc;
    }

    /**
     * libxml treats closing tags in JS and CSS as HTML. It can even close
     * an ancestor and expose the rest of the script as translatable text.
     * Replace complete bodies, leaving tag attributes and order intact.
     */
    private static function protectRawText(string $html, string $prefix, array &$bodies): string
    {
        $output = '';
        $copied = 0;
        foreach (self::tags($html) as [$name, , , $start, $end]) {
            if (($name !== 'script' && $name !== 'style') || $end === null || $end === $start) {
                continue;
            }

            $key = $prefix . '-' . count($bodies);
            $bodies[$key] = substr($html, $start, $end - $start);
            $output .= substr($html, $copied, $start - $copied) . $key;
            $copied = $end;
        }

        return $copied === 0 ? $html : $output . substr($html, $copied);
    }

    /** @return \Generator<int, array{string, bool, int, int, ?int}> Name, closing, tag start, after tag, raw body end. */
    private static function tags(string $html): \Generator
    {
        // Consume whole tags (including quoted '>' characters), comments
        // and raw text so markup examples inside them are not rewritten.
        $attributes = '(?:[^"\'<>]++|"[^"]*"|\'[^\']*\')*+';
        $token = '~<!--|<(/?)([a-z][a-z0-9:-]*)(?=[\s/>])' . $attributes . '>~i';
        $rawText = ['script', 'style', 'textarea', 'title', 'iframe', 'xmp'];
        $offset = 0;
        while (preg_match($token, $html, $match, PREG_OFFSET_CAPTURE, $offset)) {
            [$tag, $position] = $match[0];
            $offset = $position + strlen($tag);
            if ($tag === '<!--') {
                $end = strpos($html, '-->', $offset);
                if ($end === false) break;
                $offset = $end + 3;
                continue;
            }

            $name = strtolower($match[2][0]);
            $closing = $match[1][0] === '/';
            // Empty SVG titles/scripts have no closing token to consume.
            if (!$closing && !str_ends_with($tag, '/>') && in_array($name, $rawText, true)) {
                if (!preg_match("~</$name\\s*>~i", $html, $end, PREG_OFFSET_CAPTURE, $offset)) break;
                yield [$name, false, $position, $offset, $end[0][1]];
                $offset = $end[0][1] + strlen($end[0][0]);
                continue;
            }
            yield [$name, $closing, $position, $offset, null];
        }
    }

    /**
     * libxml's HTML4 parser implicitly closes h1–h6 before a paragraph.
     * Temporarily group the contents of affected headings, then unwrap them
     * before XPath, exclusions or serialization see the document. An empty
     * heading followed by a real sibling must never be "repaired".
     */
    private static function groupHeadingParagraphs(string $html, string $wrapper): string
    {
        if (!preg_match('~<h[1-6](?=[\s>])~i', $html) || stripos($html, '<p') === false) {
            return $html;
        }

        $copied = 0;
        $output = '';
        $heading = null;
        $paragraph = false;
        foreach (self::tags($html) as [$name, $closing, $position, $offset]) {
            if ($name === 'p' && !$closing && $heading !== null) {
                $paragraph = true;
            }
            if (!preg_match('/^h[1-6]$/', $name)) {
                continue;
            }

            if ($closing && $heading === $name && $paragraph) {
                $output .= substr($html, $copied, $start - $copied) . "<$wrapper>"
                    . substr($html, $start, $position - $start) . "</$wrapper>";
                $copied = $position;
            }
            $heading = $closing ? null : $name;
            $start = $offset;
            $paragraph = false;
        }

        return $copied === 0 ? $html : $output . substr($html, $copied);
    }

    /**
     * Serializes $doc as raw UTF-8 and removes the injected encoding meta.
     */
    public static function save(\DOMDocument $doc): string
    {
        $html = $doc->saveHTML();

        if ($html === false) {
            return '';
        }

        $html = self::stripEncodingMeta($doc, $html);

        return isset(self::$opaque[$doc]) ? strtr($html, self::$opaque[$doc]) : $html;
    }

    // -------------------------------------------------------------------------

    /**
     * libxml's htmlGetMetaEncoding() only scans the document's top-level
     * children and the direct children of <head>. So the meta goes first into
     * <head> when there is one, and otherwise straight onto the document —
     * which is what makes this work for FRAGMENTS, where LIBXML_HTML_NOIMPLIED
     * means no <head> is ever synthesized.
     *
     * Inserting first also means the tag we add is the first Content-Type meta
     * libxml finds, so it wins over a short `<meta charset>` further down.
     */
    private static function injectEncodingMeta(\DOMDocument $doc): void
    {
        $meta = $doc->createElement('meta');
        $meta->setAttribute('http-equiv', 'Content-Type');
        $meta->setAttribute('content', 'text/html; charset=utf-8');
        $meta->setAttribute(self::MARKER_ATTRIBUTE, '');

        $head = $doc->getElementsByTagName('head')->item(0);

        if ($head instanceof \DOMElement) {
            $head->insertBefore($meta, $head->firstChild);

            return;
        }

        // Fragment (or otherwise head-less document): a top-level meta is read
        // by libxml just the same. $doc->firstChild is null for empty input,
        // in which case insertBefore() simply appends.
        $doc->insertBefore($meta, $doc->firstChild);
    }

    /**
     * Removes the injected meta from the serialized output.
     *
     * The needle is produced by libxml itself (saveHTML($meta)), so it is
     * byte-identical to the substring inside the full dump — no guessing about
     * attribute order or quoting. Only the FIRST occurrence is replaced, and
     * the marker attribute guarantees that occurrence is ours.
     */
    private static function stripEncodingMeta(\DOMDocument $doc, string $html): string
    {
        $xpath = new \DOMXPath($doc);
        $nodes = $xpath->query('//meta[@' . self::MARKER_ATTRIBUTE . ']');

        if ($nodes === false) {
            return $html;
        }

        foreach ($nodes as $meta) {
            if (!$meta instanceof \DOMElement) {
                continue;
            }

            $needle = $doc->saveHTML($meta);

            if ($needle === false || $needle === '') {
                continue;
            }

            $position = strpos($html, $needle);

            if ($position !== false) {
                $html = substr_replace($html, '', $position, strlen($needle));
            }
        }

        return $html;
    }

    /**
     * True when the document declares a charset that is not UTF-8.
     *
     * Such a document is already parsed as that charset by libxml, so its text
     * lives in the DOM as mojibake and only survives because saveHTML() encodes
     * it straight back. Forcing UTF-8 output would turn that accidental
     * round-trip into permanent mojibake, so we leave those documents on the
     * legacy path — never worse than today.
     */
    private static function declaresConflictingCharset(\DOMDocument $doc): bool
    {
        $xpath = new \DOMXPath($doc);
        $nodes = $xpath->query('/meta | /html/head/meta');

        if ($nodes === false) {
            return false;
        }

        foreach ($nodes as $meta) {
            if (!$meta instanceof \DOMElement) {
                continue;
            }

            $charset = self::charsetFromMeta($meta);

            if ($charset === null) {
                continue;
            }

            return $charset !== 'utf-8' && $charset !== 'utf8';
        }

        return false;
    }

    private static function charsetFromMeta(\DOMElement $meta): ?string
    {
        $charset = trim($meta->getAttribute('charset'));

        if ($charset !== '') {
            return strtolower($charset);
        }

        if (strtolower($meta->getAttribute('http-equiv')) !== 'content-type') {
            return null;
        }

        if (preg_match('/(?:^|;)\s*charset\s*=\s*["\']?\s*([a-z0-9_.:-]+)/i', $meta->getAttribute('content'), $matches) !== 1) {
            return null;
        }

        return strtolower($matches[1]);
    }
}
