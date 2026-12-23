<?php

/**
 * Regression contract for issue #223: raw-text elements (<style> / <script>)
 * must survive the translation pipeline byte-for-byte.
 *
 * Root cause (reproduced live on meinhaushalt.at /en/ during the v0.10.1
 * deploy): PHP's DOMDocument::saveHTML() only emits raw UTF-8 when libxml can
 * read the output encoding from the CLASSIC meta tag
 * `<meta http-equiv="Content-Type" content="text/html; charset=utf-8">`.
 * WordPress emits the HTML5 short form `<meta charset="UTF-8">`, which libxml
 * does not recognise, so saveHTML() falls back to ASCII and encodes every
 * non-ASCII character as an HTML entity. The `<?xml encoding="UTF-8">` prefix
 * in loadHtml() only fixes INPUT parsing; it has no effect on output.
 *
 * For text nodes that is harmless — browsers decode entities in HTML text.
 * Inside <style> and <script> it is corruption: CSS and JavaScript have no
 * HTML entities, so `content: "🇩🇪"` rendered as the literal text
 * `&#127465;&#127466;` (broken switcher flags), and any emoji/umlaut in
 * inline JS turned into garbage.
 *
 * The pipeline round-trips the document TWICE (HtmlTranslator::translate()
 * and then OutputBuffer's own load/save for links + hreflang), so both
 * serializers must protect raw-text content.
 *
 * Contract:
 *   - non-ASCII inside <style> / <script> survives verbatim (no entities)
 *   - a literal "&amp;" in JS source is NOT decoded (libxml serializes raw
 *     text without escaping `&`, so a naive entity decode would corrupt it)
 *   - ordinary text nodes are still translated and still work
 *   - the real LanguageSwitcher custom-flags CSS survives the full pipeline
 *
 * Run standalone: php tests/RawTextEntityEncodingTest.php
 */

if (!function_exists('__')) {
    function __($text, $domain = null) { return $text; }
}
if (!function_exists('add_action')) {
    $GLOBALS['_deepglot_rawtext_actions'] = [];
    function add_action($hook, $callback, $priority = 10, $accepted_args = 1) {
        $GLOBALS['_deepglot_rawtext_actions'][$hook][] = $callback;
    }
}
if (!function_exists('is_admin')) {
    function is_admin() { return false; }
}
if (!function_exists('wp_doing_ajax')) {
    function wp_doing_ajax() { return false; }
}
if (!function_exists('wp_is_json_request')) {
    function wp_is_json_request() { return false; }
}
if (!function_exists('is_amp_endpoint')) {
    function is_amp_endpoint() { return false; }
}
if (!function_exists('get_query_var')) {
    function get_query_var($key, $default = '') { return $default; }
}
if (!function_exists('home_url')) {
    function home_url($path = '/') { return 'https://example.com' . $path; }
}
if (!function_exists('add_query_arg')) {
    function add_query_arg() { $args = func_get_args(); return (string) end($args); }
}
if (!function_exists('get_option')) {
    $GLOBALS['_deepglot_options'] = [];
    function get_option($key, $default = false) { return $GLOBALS['_deepglot_options'][$key] ?? $default; }
    function update_option($key, $value) { $GLOBALS['_deepglot_options'][$key] = $value; return true; }
    function get_transient($key) { return false; }
    function set_transient($key, $value, $ttl = 0) { return true; }
    function is_wp_error($value) { return false; }
    function wp_parse_args($args, $defaults = []) { return array_merge($defaults, is_array($args) ? $args : []); }
    function wp_json_encode($data, $options = 0, $depth = 512) { return json_encode($data, $options, $depth); }
    function sanitize_text_field($value) { return trim((string) $value); }
    function sanitize_textarea_field($value) { return trim((string) $value); }
    function esc_url_raw($value) { return (string) $value; }
    function untrailingslashit($value) { return rtrim((string) $value, '/'); }
    if (!defined('DAY_IN_SECONDS')) { define('DAY_IN_SECONDS', 86400); }
}

require_once __DIR__ . '/../includes/Config/Options.php';
require_once __DIR__ . '/../includes/Api/Client.php';
require_once __DIR__ . '/../includes/Support/TranslationCache.php';
require_once __DIR__ . '/../includes/Support/UrlLanguageResolver.php';
require_once __DIR__ . '/../includes/Support/SiteRouting.php';
require_once __DIR__ . '/../includes/Support/BotDetector.php';
require_once __DIR__ . '/../includes/Frontend/JsonLdTranslator.php';
require_once __DIR__ . '/../includes/Support/HtmlDocument.php';
require_once __DIR__ . '/../includes/Frontend/HtmlTranslator.php';
require_once __DIR__ . '/../includes/Frontend/LinkRewriter.php';
require_once __DIR__ . '/../includes/Frontend/HreflangInjector.php';
require_once __DIR__ . '/../includes/Frontend/RequestRouter.php';
require_once __DIR__ . '/../includes/Frontend/OutputBuffer.php';

use Deepglot\Api\Client;
use Deepglot\Config\Options;
use Deepglot\Frontend\HreflangInjector;
use Deepglot\Frontend\HtmlTranslator;
use Deepglot\Frontend\LinkRewriter;
use Deepglot\Frontend\OutputBuffer;
use Deepglot\Frontend\RequestRouter;
use Deepglot\Support\SiteRouting;
use Deepglot\Support\TranslationCache;
use Deepglot\Support\UrlLanguageResolver;

class RawTextFakeClient extends Client
{
    /** @var string[] */
    public array $sentTexts = [];

    public function __construct() {}

    public function translate(array $texts, string $langFrom, string $langTo, string $requestUrl = '', int $bot = 0, ?int $timeout = null)
    {
        foreach ($texts as $text) {
            $this->sentTexts[] = $text;
        }

        return [
            'from_words' => $texts,
            'to_words' => array_map(static fn(string $text) => '[en] ' . $text, $texts),
        ];
    }
}

class RawTextNullCache extends TranslationCache
{
    public function getMany(array $texts, string $from, string $to): array { return []; }
    public function setMany(array $translations, string $from, string $to): array { return array_fill_keys(array_keys($translations), true); }
}

class RawTextRouter extends RequestRouter
{
    public function __construct() {}
    public function getCurrentLanguage(): ?string { return 'en'; }
}

function rawAssert(bool $condition, string $message): void
{
    if (!$condition) {
        fwrite(STDERR, '✗ ' . $message . PHP_EOL);
        exit(1);
    }
}

update_option(Options::OPTION_KEY, array_merge(Options::defaults(), [
    'enabled' => true,
    'api_key' => 'dg_test_key',
    'source_language' => 'de',
    'target_languages' => ['en'],
    'runtime_config_synced_at' => time(),
]));

$options = new Options();
$_SERVER['HTTP_HOST'] = 'example.com';
$_SERVER['REQUEST_URI'] = '/en/';

// The exact CSS LanguageSwitcher ships (assets/css/switcher.css) plus the
// per-instance custom-flag override it renders inline.
$switcherCss = '.deepglot-flag--de::before { content: "🇩🇪"; }' . "\n"
    . '.deepglot-flag--en::before { content: "🇬🇧"; }';
$customFlagCss = '.deepglot-switcher[data-deepglot-instance="default"] .deepglot-flag--en::before{content:"🇺🇸";}';

// -----------------------------------------------------------------------
// 1. HtmlTranslator round-trip (serializer #1)
// -----------------------------------------------------------------------
$client = new RawTextFakeClient();
$translator = new HtmlTranslator($client, $options, new RawTextNullCache());

$html = '<!DOCTYPE html><html lang="de"><head>'
    . '<meta charset="UTF-8">'
    . '<title>Käsekuchen</title>'
    . '<style>' . $switcherCss . '</style>'
    . '</head><body>'
    . '<style class="deepglot-switcher__custom-flags">' . $customFlagCss . '</style>'
    . '<p>Größere Käse — Übersicht</p>'
    . '<script>var flag = "🇬🇧"; var amp = "&amp;"; if (a < b && c) { go(); }</script>'
    . '</body></html>';

$out = $translator->translate($html, 'en', 'https://example.com/en/', 0);

rawAssert(
    strpos($out, 'content: "🇩🇪"') !== false,
    'HtmlTranslator keeps the raw 🇩🇪 emoji in <style>, got: ' . substr(strstr($out, '<style') ?: $out, 0, 160)
);
rawAssert(
    strpos($out, '&#127465;') === false && strpos($out, '&#127466;') === false,
    'HtmlTranslator emits no numeric entities for the flag emoji'
);
rawAssert(
    strpos($out, 'content:"🇺🇸"') !== false,
    'The inline custom-flags override keeps its raw 🇺🇸 emoji (the switcher bug on meinhaushalt.at)'
);
rawAssert(
    strpos($out, 'var flag = "🇬🇧"') !== false,
    'HtmlTranslator keeps raw emoji inside <script>'
);
rawAssert(
    strpos($out, 'var amp = "&amp;"') !== false,
    'A literal "&amp;" in JS source is preserved verbatim (must NOT be entity-decoded)'
);
rawAssert(
    strpos($out, 'if (a < b && c)') !== false,
    'JS operators inside <script> are not escaped'
);

// Text nodes must still be translated, and now come out as raw UTF-8 too:
// fixing the output encoding at the source means the whole document stops
// being entity-escaped, which is valid HTML and a few percent smaller.
rawAssert(
    strpos($out, '[en] Größere Käse — Übersicht') !== false,
    'Ordinary text nodes are translated and emitted as raw UTF-8, got: ' . substr($out, 0, 200)
);
rawAssert(
    strpos($out, '&auml;') === false && strpos($out, '&ouml;') === false,
    'Text nodes are no longer entity-escaped'
);
// The encoding meta is a serializer implementation detail — it must never
// reach the browser, or every translated page would grow a foreign tag.
rawAssert(
    strpos($out, 'http-equiv') === false && strpos($out, 'data-deepglot-charset') === false,
    'The injected encoding meta is stripped from the output, got: ' . substr($out, 0, 200)
);
// <style>/<script> content must never reach the translation API (quota!).
foreach ($client->sentTexts as $sent) {
    rawAssert(
        strpos($sent, 'deepglot-flag') === false && strpos($sent, 'var flag') === false,
        'Raw-text content is never sent to the translation API, but got: ' . $sent
    );
}

// -----------------------------------------------------------------------
// 2. Full OutputBuffer pipeline (serializer #1 + #2 back to back)
// -----------------------------------------------------------------------
$resolver = new UrlLanguageResolver('de', ['en']);
$routing = new SiteRouting($resolver, 'https://example.com', 'PATH_PREFIX', []);
$buffer = new OutputBuffer(
    $options,
    $resolver,
    new HtmlTranslator(new RawTextFakeClient(), $options, new RawTextNullCache()),
    new LinkRewriter($routing),
    new HreflangInjector($options, $routing),
    new RawTextRouter(),
    $routing
);

// #437: check serialized output directly. Reparsing it with libxml would
// itself move paragraphs out of headings and invalidate the assertion.
$heading = '<h1 class="title"><p>First line<br>Second line</p></h1>';
$literal = '<h2><p>Literal</p></h2>';
$script = '<script>const sample = ' . json_encode($literal) . ';</script>';
$fixture = '<html><head>' . $script . '</head><body>'
    . $heading . '<p>Outside</p><H6 data-test="a > b"> <P class="inner">Another</P><p>Last</p></H6>'
    . '<h3></h3><p>Sibling</p><!--' . $literal . '--></body></html>';
$large = '<html><head><script>' . str_repeat('x', 1200000) . '</script></head><body>' . $heading . '</body></html>';
rawAssert(str_contains($buffer->processSource($large), $heading), 'Large inline scripts must not disable heading protection');
$source = $buffer->processSource($fixture);
$target = $buffer->process($fixture, 'en');
rawAssert(str_contains($source, $heading . '<p>Outside</p>'), 'Source heading must contain its paragraph only');
rawAssert(str_contains($target, '<h1 class="title"><p>[en] First line<br>[en] Second line</p></h1>'),
    'Translated heading must keep both lines inside the paragraph');
foreach ([$source, $target] as $page) {
    rawAssert(preg_match('~<h6 data-test="a (?:>|&gt;) b"> <p class="inner">[^<]+</p><p>[^<]+</p></h6><h3></h3><p>~', $page) === 1,
        'Preserve multiple paragraphs, quoted attributes and unrelated siblings');
    rawAssert(str_contains($page, $script) && str_contains($page, '<!--' . $literal . '-->'), 'Leave script and comment literals alone');
}

$edgeClient = new class extends RawTextFakeClient {
    public function translate(array $texts, string $langFrom, string $langTo, string $requestUrl = '', int $bot = 0, ?int $timeout = null)
    {
        $this->sentTexts = $texts;
        return ['from_words' => $texts, 'to_words' => ['Choose', 'a colour', 'today', '  Details  ']];
    }
};
$edgeCache = new class extends RawTextNullCache {
    public array $values = [];
    public function getMany(array $texts, string $from, string $to): array { return $this->values; }
    public function setMany(array $translations, string $from, string $to): array {
        $this->values = $translations;
        return parent::setMany($translations, $from, $to);
    }
};
$edgeTranslator = new HtmlTranslator($edgeClient, $options, $edgeCache);
$edgeHtml = "<div><strong>Wähle</strong> eine Farbe <em>heute</em>\t\u{00a0}Infos \n</div>";
foreach (['fresh', 'cached'] as $pass) {
    $edgeClient->sentTexts = [];
    $result = $edgeTranslator->translate($edgeHtml, 'en');
    rawAssert(str_contains($result, "<strong>Choose</strong> a colour <em>today</em>\t\u{00a0}Details \n"),
        "Restore exact original whitespace on $pass output");
    rawAssert($pass === 'fresh' ? in_array(' eine Farbe ', $edgeClient->sentTexts, true) : !$edgeClient->sentTexts,
        'Preserve cache keys and reuse cached translations');
}

$piped = $buffer->process($html, 'en');

rawAssert(
    strpos($piped, 'content: "🇩🇪"') !== false,
    'Flag emoji survives BOTH round-trips (translate + link/hreflang pass), got: '
        . substr(strstr($piped, '<style') ?: $piped, 0, 160)
);
rawAssert(
    strpos($piped, 'content:"🇺🇸"') !== false,
    'Custom-flags override survives the full pipeline'
);
rawAssert(
    strpos($piped, '&#127465;') === false,
    'No entity-mangled emoji anywhere in the final output'
);
rawAssert(
    strpos($piped, 'var amp = "&amp;"') !== false,
    'Literal "&amp;" in JS survives the full pipeline'
);
rawAssert(
    strpos($piped, '<html lang="en"') !== false,
    'Pipeline still switches <html lang> (no regression)'
);

// -----------------------------------------------------------------------
// 3. Fragments have no <head>, so an encoding-meta trick cannot work there.
//    The raw-text protection must be independent of document shape.
// -----------------------------------------------------------------------
$fragment = '<div><style>.a::before{content:"🇦🇹"}</style><p>Grüße</p></div>';
$fragOut = (new HtmlTranslator(new RawTextFakeClient(), $options, new RawTextNullCache()))
    ->translate($fragment, 'en', '', 0);
rawAssert(
    strpos($fragOut, 'content:"🇦🇹"') !== false,
    'Raw-text protection also works on a fragment without <head>, got: ' . $fragOut
);

// -----------------------------------------------------------------------
// 4. Pure-ASCII raw text is untouched (the fix must not rewrite what is fine).
// -----------------------------------------------------------------------
$ascii = '<html><head><meta charset="UTF-8"></head><body>'
    . '<script src="/x.js"></script>'
    . '<script>var plain = "ok"; a &&= b;</script>'
    . '<p>Hallo</p></body></html>';
$asciiOut = (new HtmlTranslator(new RawTextFakeClient(), $options, new RawTextNullCache()))
    ->translate($ascii, 'en', '', 0);
rawAssert(
    strpos($asciiOut, 'var plain = "ok"; a &&= b;') !== false,
    'Pure-ASCII script content passes through unchanged, got: ' . substr($asciiOut, 0, 200)
);
rawAssert(
    strpos($asciiOut, '<script src="/x.js"></script>') !== false,
    'Empty <script src> element is preserved'
);

// -----------------------------------------------------------------------
// 5. Literal charset-looking markup in comments or raw-text elements is not a
//    document charset declaration. It must not block the injected UTF-8 meta,
//    or raw-text emoji will regress to numeric entities.
// -----------------------------------------------------------------------
$nestedMetaLiteral = '<html><head>'
    . '<!-- <meta charset="ISO-8859-1"> -->'
    . '<script>var headLiteral = \'<meta charset="ISO-8859-1">\';</script>'
    . '<meta charset="UTF-8">'
    . '<style>.flag::before{content:"🇩🇪"}</style>'
    . '</head><body>'
    . '<script>var literal = \'<meta charset="ISO-8859-1">\'; var flag = "🇬🇧";</script>'
    . '<p>Käse</p></body></html>';
$nestedMetaLiteralOut = (new HtmlTranslator(new RawTextFakeClient(), $options, new RawTextNullCache()))
    ->translate($nestedMetaLiteral, 'en', '', 0);
rawAssert(
    strpos($nestedMetaLiteralOut, 'content:"🇩🇪"') !== false,
    'A fake Latin-1 meta inside comments must not re-enable style entity escaping, got: '
        . substr($nestedMetaLiteralOut, 0, 240)
);
rawAssert(
    strpos($nestedMetaLiteralOut, 'var flag = "🇬🇧"') !== false,
    'A fake Latin-1 meta inside script text must not re-enable script entity escaping, got: '
        . substr($nestedMetaLiteralOut, 0, 240)
);
rawAssert(
    strpos($nestedMetaLiteralOut, '&#127465;') === false && strpos($nestedMetaLiteralOut, '&#127466;') === false,
    'Literal nested meta text must not block raw UTF-8 serialization'
);

// -----------------------------------------------------------------------
// 6. The pipeline serializes the SAME document twice (translate, then the
//    link/hreflang pass). The injected meta must not accumulate, and a page
//    that already ships its own classic Content-Type meta must not get a
//    second one.
// -----------------------------------------------------------------------
$twice = $buffer->process($buffer->process($html, 'en'), 'en');
rawAssert(
    substr_count($twice, 'http-equiv') === 0,
    'Re-processing an already-processed page accumulates no encoding meta, got: ' . substr($twice, 0, 200)
);

$ownMeta = '<html lang="de"><head><meta http-equiv="Content-Type" content="text/html; charset=utf-8">'
    . '<style>.a{content:"🇩🇪"}</style></head><body><p>Käse</p></body></html>';
$ownMetaOut = (new HtmlTranslator(new RawTextFakeClient(), $options, new RawTextNullCache()))
    ->translate($ownMeta, 'en', '', 0);
rawAssert(
    substr_count($ownMetaOut, 'http-equiv') === 1,
    'A page with its own Content-Type meta keeps exactly one, got: ' . substr($ownMetaOut, 0, 200)
);
rawAssert(
    strpos($ownMetaOut, 'content:"🇩🇪"') !== false,
    'A page with its own Content-Type meta still serializes raw UTF-8'
);

// -----------------------------------------------------------------------
// 7. A document that declares a NON-UTF-8 charset was parsed as that charset,
//    so its text only survives today because saveHTML() escapes it straight
//    back. Forcing UTF-8 output there would turn that into permanent mojibake,
//    so such documents must stay on the legacy (entity) path — never worse
//    than before the fix.
// -----------------------------------------------------------------------
$latin = '<html><head><meta charset="ISO-8859-1"></head><body><p>Test</p></body></html>';
$latinOut = (new HtmlTranslator(new RawTextFakeClient(), $options, new RawTextNullCache()))
    ->translate($latin, 'en', '', 0);
rawAssert(
    strpos($latinOut, 'http-equiv') === false,
    'A non-UTF-8 document is left on the legacy path and gets no injected meta, got: ' . substr($latinOut, 0, 200)
);

// The same opt-out must hold for the CLASSIC spelling, where the charset hides
// inside `content` — that is the form libxml itself reads, so missing it would
// leave a genuinely Latin-1 page being re-serialized as UTF-8 (mojibake).
$latinClassic = '<html><head><meta http-equiv="Content-Type" content="text/html; charset=ISO-8859-1">'
    . '</head><body><p>Test</p></body></html>';
$latinClassicOut = (new HtmlTranslator(new RawTextFakeClient(), $options, new RawTextNullCache()))
    ->translate($latinClassic, 'en', '', 0);
rawAssert(
    substr_count($latinClassicOut, 'http-equiv') === 1,
    'A non-UTF-8 http-equiv declaration keeps the legacy path and gets no injected meta, got: '
        . substr($latinClassicOut, 0, 200)
);

// -----------------------------------------------------------------------
// 8. Two paths the decoy case in 5. does not reach, because it always ships a
//    real <meta charset="UTF-8"> to fall back on: a page that declares NO
//    charset at all, and a FRAGMENT (no <head>, so the encoding meta goes
//    top-level). Both must still ignore charset-looking script text — the
//    dynamic translator round-trips fragments on every AJAX render.
// -----------------------------------------------------------------------
$decoyNoRealMeta = '<html><head><script>var t = \'<meta charset="ISO-8859-1">\';</script>'
    . '<style>.a{content:"🇩🇪"}</style></head><body><p>Käse</p></body></html>';
$decoyNoRealMetaOut = (new HtmlTranslator(new RawTextFakeClient(), $options, new RawTextNullCache()))
    ->translate($decoyNoRealMeta, 'en', '', 0);
rawAssert(
    strpos($decoyNoRealMetaOut, 'content:"🇩🇪"') !== false,
    'A page declaring no charset still serializes raw UTF-8 despite script decoy text, got: '
        . substr($decoyNoRealMetaOut, 0, 240)
);

$decoyFragment = '<div><script>var t = \'<meta charset="ISO-8859-1">\';</script>'
    . '<style>.a{content:"🇩🇪"}</style></div>';
$decoyFragmentOut = (new HtmlTranslator(new RawTextFakeClient(), $options, new RawTextNullCache()))
    ->translate($decoyFragment, 'en', '', 0);
rawAssert(
    strpos($decoyFragmentOut, 'content:"🇩🇪"') !== false,
    'A head-less fragment still serializes raw UTF-8 despite script decoy text, got: '
        . substr($decoyFragmentOut, 0, 240)
);
rawAssert(
    strpos($decoyFragmentOut, 'http-equiv') === false
        && strpos($decoyFragmentOut, 'data-deepglot-charset') === false,
    'The fragment keeps no injected encoding meta in its output, got: ' . substr($decoyFragmentOut, 0, 240)
);

// -----------------------------------------------------------------------
// 9. The charset lookup is deliberately scoped to the places libxml itself
//    reads (htmlGetMetaEncoding scans top-level children and direct children
//    of <head>). A stray <meta charset> in the BODY does not drive the parse
//    encoding, so treating it as a declaration would strand a genuinely UTF-8
//    page on the entity path. Widening the query to `//meta` reintroduces
//    exactly that, and nothing else in this file would notice.
// -----------------------------------------------------------------------
$bodyMetaOnly = '<html><head><style>.a{content:"🇩🇪"}</style></head>'
    . '<body><meta charset="ISO-8859-1"><p>Kaese</p></body></html>';
$bodyMetaOnlyOut = (new HtmlTranslator(new RawTextFakeClient(), $options, new RawTextNullCache()))
    ->translate($bodyMetaOnly, 'en', '', 0);
rawAssert(
    strpos($bodyMetaOnlyOut, 'content:"🇩🇪"') !== false,
    'A charset meta in <body> must not disable UTF-8 serialization, got: '
        . substr($bodyMetaOnlyOut, 0, 240)
);

// #464: libxml treats closing tags in JS strings as markup. Closing an
// ancestor leaks code as visible text. Other tags can disappear silently.
$nested = <<<'JS'
const first = '<i>A</i><p>B</p><li>C</li>';
const second = "<i>A</i><p>B</p><li>C</li><div>D</div>";
window.probeDone = true;
JS;
$tabs = <<<'JS'
tabs.innerHTML = '<button>A</button><button>B</button><span class="ind"></span>';
JS;
$css = ".label::after{content:'</i> Ä &amp;'}\r\n";
$schema = '{"@context":"https://schema.org","@type":"Article","headline":"Nachricht","description":"<i>Text</i>"}';
$inline = '<!DOCTYPE html><html><head><!-- <script> -->'
    . '<style>' . $css . '</style><script type="application/ld+json">' . $schema . '</script></head>'
    . '<body><h2><p>Beispiel</p></h2><div data-test=">"><SCRIPT data-test="a > b">' . $nested . '</SCRIPT>'
    . '<script>' . $tabs . '</script></div></body></html>';
// The previous plugin used the native HTML parser. Some builds
// already preserved end tags. Probe independently of HtmlDocument so the
// test requires ordinary translation for keys that were never damaged.
$native = new DOMDocument();
$native->loadHTML('<html><body><div><script>x="<i>Text</i></div>";</script>Folgetext</div></body></html>',
    LIBXML_HTML_NOIMPLIED | LIBXML_HTML_NODEFDTD | LIBXML_NOWARNING | LIBXML_NOERROR);
$nativeBody = $native->getElementsByTagName('script')->item(0)->textContent;
$intact = $nativeBody === 'x="<i>Text</i></div>";';
rawAssert($intact || $nativeBody === 'x="<i>Text', 'Unexpected native script parsing behavior');
fwrite(STDOUT, 'RawText native parser ' . LIBXML_LOADED_VERSION . ($intact ? " intact\n" : " strips end tags\n"));
$expectedDescription = $intact ? '[en] <i>Text</i>' : '<i>Text</i>';
$client = new RawTextFakeClient();
$translator = new HtmlTranslator($client, $options, new RawTextNullCache());
$pipeline = new OutputBuffer($options, $resolver, $translator, new LinkRewriter($routing),
    new HreflangInjector($options, $routing), new RawTextRouter(), $routing);
foreach (['source' => $pipeline->processSource($inline), 'translator' => $translator->translate($inline, 'en'),
          'target' => $pipeline->process($inline, 'en')] as $stage => $result) {
    rawAssert(str_contains($result, '>' . $nested . '</script>'), "$stage keeps nested closing tags and all code");
    rawAssert(str_contains($result, '>' . $tabs . '</script>'), "$stage keeps the two buttons and sibling indicator");
    rawAssert(str_contains($result, '<style>' . $css . '</style>'), "$stage keeps CSS bytes");
    preg_match('~<script type="application/ld\+json">(.*?)</script>~s', $result, $matches);
    $article = json_decode($matches[1] ?? '', true);
    $prefix = $stage === 'source' ? '' : '[en] ';
    rawAssert(($article['headline'] ?? null) === $prefix . 'Nachricht'
        && ($article['description'] ?? null) === ($stage === 'source' ? '<i>Text</i>' : $expectedDescription), "$stage retains structured data");
}
rawAssert(array_diff($client->sentTexts, ['Beispiel', 'Nachricht', '<i>Text</i>']) === [], 'No code enters translation');

// Only exact pre-repair keys may start work. A cache hit for a previously
// truncated value is not a translation of the repaired string.
require_once __DIR__ . '/../includes/Support/TranslationWarmer.php';
class RawTextWarmer extends \Deepglot\Support\TranslationWarmer
{
    public array $queued = [];
    public function __construct() {}
    public function enqueue(array $texts, string $sourceLang, string $targetLang, string $requestUrl = ''): bool
    {
        $this->queued = array_merge($this->queued, $texts);
        return true;
    }
}
class RawTextStock extends RawTextNullCache
{
    public array $stock = ['<i>Text' => 'Broken'];
    public function getMany(array $texts, string $from, string $to): array
    {
        return array_intersect_key($this->stock, array_flip($texts));
    }
}
if (!function_exists('apply_filters')) {
    function apply_filters($hook, $value, ...$args) {
        return $hook === 'deepglot_max_sync_batches' ? ($GLOBALS['rawLimit'] ?? $value) : $value;
    }
}
$GLOBALS['rawLimit'] = 1;
$stock = new RawTextStock();
$client = new RawTextFakeClient();
$warmer = new RawTextWarmer();
$guarded = new HtmlTranslator($client, $options, $stock, null, $warmer);
$articleFrom = static function (string $html): array {
    preg_match('~<script type="application/ld\+json">(.*?)</script>~s', $html, $matches);
    return json_decode($matches[1], true, 512, JSON_THROW_ON_ERROR);
};
$rendered = $guarded->translate($inline, 'en');
rawAssert($articleFrom($rendered)['description'] === $expectedDescription, 'Only a repaired miss must retain the complete original');
rawAssert($articleFrom($rendered)['headline'] === '[en] Nachricht', 'Unchanged schema text still translates');
$eligible = $intact ? ['Beispiel', 'Nachricht', '<i>Text</i>'] : ['Beispiel', 'Nachricht'];
rawAssert($client->sentTexts === $eligible && !$warmer->queued, 'Only unchanged keys can incur cost');
rawAssert($guarded->getLastPendingSegmentCount() === 0 && !defined('DONOTCACHEPAGE'), 'Schema-only fallback is final, not queued work');

$escaped = str_replace('</i>"}', '<\\/i>"}', $inline);
rawAssert($articleFrom($guarded->translate($escaped, 'en'))['description'] === '[en] <i>Text</i>', 'Escaped end tags were already intact');
$duplicate = str_replace('Beispiel', '&lt;i&gt;Text&lt;/i&gt;', $inline);
rawAssert($articleFrom($guarded->translate($duplicate, 'en'))['description'] === '[en] <i>Text</i>', 'An existing visible key stays eligible');
$stock->stock['<i>Text</i>'] = '<i>Exact</i>';
rawAssert($articleFrom($guarded->translate($inline, 'en'))['description'] === '<i>Exact</i>', 'Reuse exact stock');
unset($stock->stock['<i>Text</i>']);

$changed = '<html><body><div><script>x="</div>";</script>Folgetext</div>'
    . '<div><script type="application/ld+json">{"@type":"Article","headline":"Neu","description":"</div>"}</script></div>'
    . '<p>Normal</p></body></html>';
$client->sentTexts = [];
$rendered = $guarded->translateInline($changed, 'en');
$eligibleChanged = $intact ? ['Folgetext', 'Normal', 'Neu', '</div>'] : ['Normal'];
rawAssert($client->sentTexts === $eligibleChanged
    && str_contains($rendered, $intact ? '>[en] Folgetext</div>' : '>Folgetext</div>')
    && $articleFrom($rendered)['headline'] === ($intact ? '[en] Neu' : 'Neu'),
    'Only newly parseable blocks and shifted text are protected');

$GLOBALS['rawLimit'] = 0;
$guarded->translate($changed, 'en');
rawAssert($warmer->queued === $eligibleChanged, 'Deferred work excludes repaired keys');
$GLOBALS['rawLimit'] = 1;
$warmer->queued = [];
$partial = new class extends RawTextFakeClient {
    public function translate(array $texts, string $langFrom, string $langTo, string $requestUrl = '', int $bot = 0, ?int $timeout = null)
    {
        return ['from_words' => ['Beispiel', '<i>Text</i>'], 'to_words' => ['Example', 'Returned description']];
    }
};
$mixed = (new HtmlTranslator($partial, $options, $stock, null, $warmer))->translate($inline, 'en');
rawAssert($articleFrom($mixed)['description'] === ($intact ? 'Returned description' : '<i>Text</i>') && $warmer->queued === ['Nachricht']
    && str_contains($mixed, 'Example'), 'Partial response retries only eligible text and cannot inject a protected result');

rawAssert($guarded->getLastPendingSegmentCount() === ($intact ? 4 : 2), 'Count deferred keys and any untranslatable visible copy');
foreach (['<svg><title/></svg>', '<svg><script href="x"/></svg>'] as $icon) {
    $fixture = str_replace('<body>', '<body>' . $icon, $inline);
    foreach ([$pipeline->processSource($fixture), $pipeline->process($fixture, 'en')] as $output) {
        rawAssert(str_contains($output, $nested) && !str_contains($output, 'dg-heading-'), 'SVG must not swallow a later script');
    }
}
$latinScript = '<html><head><meta http-equiv="Content-Type" content="text/html; charset=ISO-8859-1">'
    . "<script>x='<i>\xf6</i>'</script></head><body>End</body></html>";
$latinResult = $pipeline->processSource($latinScript);
rawAssert(str_contains($latinResult, "<script>x='<i>\xf6</i>'</script>") && str_contains($latinResult, '<body>End'), 'Legacy bytes cannot truncate the response');
update_option(Options::OPTION_KEY, array_merge($options->all(), ['enable_dynamic_translation' => true]));
$widget = '<html><body><div class="cc-window" data-nosnippet="true"><script>x="</div>";</script>Folgetext</div></body></html>';
$protectedWidget = $guarded->translate($widget, 'en');
rawAssert(str_contains($protectedWidget, 'data-deepglot-stock-only=') === !$intact
    && str_contains($protectedWidget, $intact ? '>[en] Folgetext</div>' : '>Folgetext</div>')
    && $guarded->getLastPendingSegmentCount() === ($intact ? 0 : 1)
    && defined('DONOTCACHEPAGE'), 'Dynamic and full-page caches respect visible misses');
foreach (['', ' translate="yes"', ' translate=""'] as $setting) {
    $once = $pipeline->process(str_replace('<html>', '<html' . $setting . '>', $inline), 'en');
    $twice = $pipeline->process($once, 'en');
    rawAssert($articleFrom($twice) === $articleFrom($once) && str_contains($twice, $tabs), 'A second page pass must not submit re-encoded JSON-LD');
}
$stock->stock['<i>Text</i>'] = '<i>Exact</i>';
$stockPipeline = new OutputBuffer($options, $resolver, $guarded, new LinkRewriter($routing),
    new HreflangInjector($options, $routing), new RawTextRouter(), $routing);
$once = $stockPipeline->process(str_replace('<html>', '<html translate="yes">', $inline), 'en');
$client->sentTexts = [];
$twice = $stockPipeline->process($once, 'en');
rawAssert($client->sentTexts === [] && $articleFrom($twice)['description'] === '<i>Exact</i>', 'No requests for previously translated exact values');
$legacyUtf8 = str_replace("\xf6", "Ö", $latinScript);
rawAssert(str_contains($pipeline->processSource($legacyUtf8), "<script>x='<i>Ö</i>'</script>"), 'Preserve valid UTF-8 bytes under a conflicting declaration');

$legacySchema = str_replace('</head>', '<script type="application/ld+json">{"@type":"Article","headline":"Titel"}</script></head>', $latinScript);
rawAssert($articleFrom($pipeline->process($legacySchema, 'en'))['headline'] === '[en] Titel', 'Legacy charset still allows structured text translation');

fwrite(STDOUT, "RawTextEntityEncodingTest: OK\n");
