<?php

namespace Deepglot\Admin;

use Deepglot\Api\Client;
use Deepglot\Config\Options;
use Deepglot\Config\SwitcherTemplates;
use Deepglot\Support\RequestInput;
use Deepglot\Support\UrlTranslationSync;
use Deepglot\Support\WriterLock;

/**
 * Admin settings page with guided onboarding wizard.
 *
 * Renders a step-by-step setup guide when the plugin is not yet configured,
 * and a compact settings form with a live connection indicator once configured.
 */
class SettingsPage
{
    private Options $options;
    private ?UrlTranslationSync $urlSync;

    private const DASHBOARD_URL = 'https://deepglot.ai';

    public function __construct(Options $options, ?UrlTranslationSync $urlSync = null)
    {
        $this->options = $options;
        $this->urlSync = $urlSync;
    }

    public function register(): void
    {
        add_action('admin_menu', [$this, 'registerMenu']);
        add_action('admin_init', [$this, 'registerSettings']);
        add_action('admin_enqueue_scripts', [$this, 'enqueueStyles']);
        add_action('admin_notices', [$this, 'maybeRenderQuotaNotice']);
        add_action('admin_notices', [$this, 'maybeRenderInvalidApiKeyNotice']);
        add_action('admin_notices', [$this, 'maybeRenderBlockedLockNotice']);

        if ($this->urlSync !== null) {
            add_action('admin_post_deepglot_url_sync_preview', [$this, 'handleUrlSyncPreview']);
            add_action('admin_post_deepglot_url_sync_start', [$this, 'handleUrlSyncStart']);
            add_action('admin_post_deepglot_url_sync_control', [$this, 'handleUrlSyncControl']);
        }
    }

    public function handleUrlSyncPreview(): void
    {
        $this->requireUrlSyncAdminRequest('deepglot_url_sync_preview');

        $languages = $this->requestedUrlSyncLanguages();
        $limit = absint(RequestInput::post('max_urls', '100'));
        $sourceOffset = absint(RequestInput::post('source_offset', '0'));
        $result = $this->urlSync->preview($languages, $limit, $sourceOffset);

        if (is_wp_error($result)) {
            $this->redirectAfterUrlSync('error', $result->get_error_message());
        }

        set_transient(
            $this->urlSyncAdminPreviewKey(),
            $result,
            UrlTranslationSync::PREVIEW_TTL
        );
        $this->redirectAfterUrlSync(
            'success',
            __('The URL preview is ready. Check the selection and then confirm the start.', 'deepglot')
        );
    }

    public function handleUrlSyncStart(): void
    {
        $this->requireUrlSyncAdminRequest('deepglot_url_sync_start');

        $languages = $this->requestedUrlSyncLanguages();
        $limit = absint(RequestInput::post('max_urls', '100'));
        $previewToken = RequestInput::post('preview_token');
        $sourceOffset = absint(RequestInput::post('source_offset', '0'));
        $result = $this->urlSync->start($languages, $limit, $previewToken, $sourceOffset);

        if (is_wp_error($result)) {
            delete_transient($this->urlSyncAdminPreviewKey());
            $this->redirectAfterUrlSync('error', $result->get_error_message());
        }

        delete_transient($this->urlSyncAdminPreviewKey());
        $this->redirectAfterUrlSync(
            'success',
            __('URL synchronization has started.', 'deepglot')
        );
    }

    public function handleUrlSyncControl(): void
    {
        $this->requireUrlSyncAdminRequest('deepglot_url_sync_control');
        $action = sanitize_key(RequestInput::post('sync_action'));
        $methods = [
            'pause' => 'pause',
            'resume' => 'resume',
            'cancel' => 'cancel',
            'retry_failed' => 'retryFailed',
        ];

        if (!isset($methods[$action])) {
            $this->redirectAfterUrlSync('error', __('Invalid action.', 'deepglot'));
        }

        $changed = $this->urlSync->{$methods[$action]}();
        $this->redirectAfterUrlSync(
            $changed ? 'success' : 'error',
            $changed
                ? __('The status of the URL synchronization has been updated.', 'deepglot')
                : __('The URL synchronization could not be changed in its current state.', 'deepglot')
        );
    }

    private function requireUrlSyncAdminRequest(string $nonceAction): void
    {
        if (!current_user_can('manage_options') || $this->urlSync === null) {
            wp_die(esc_html__('You need administrator rights for this action.', 'deepglot'));
        }

        check_admin_referer($nonceAction);
    }

    /** @return string[] */
    private function requestedUrlSyncLanguages(): array
    {
        return array_values(array_filter(array_map(
            static fn($language): string => sanitize_key($language),
            RequestInput::postArray('target_languages')
        )));
    }

    private function urlSyncAdminPreviewKey(): string
    {
        return 'deepglot_url_sync_admin_preview_' . get_current_user_id();
    }

    private function redirectAfterUrlSync(string $type, string $message): void
    {
        set_transient(
            'deepglot_url_sync_notice_' . get_current_user_id(),
            ['type' => $type, 'message' => $message],
            MINUTE_IN_SECONDS
        );
        wp_safe_redirect(admin_url('options-general.php?page=deepglot#deepglot-url-sync'));
        exit;
    }

    /**
     * Surfaces a revoked, rotated, or mistyped API key (#245).
     *
     * The Client sets the `deepglot_invalid_api_key` transient whenever the
     * backend answers a translation request with HTTP 401. Unlike an exhausted
     * quota this stops translation completely — cached pages keep serving, but
     * nothing new is ever translated. It is reported at error level because
     * only an operator can fix it, and the transient's TTL clears the notice
     * once the key works again.
     */
    public function maybeRenderInvalidApiKeyNotice(): void
    {
        if (
            !current_user_can('manage_options')
            || !Client::hasInvalidApiKeyMarkerFor($this->options)
        ) {
            return;
        }

        // Project list — the API keys themselves live under
        // /projekte/<id>/api-keys, and the plugin does not know the project id.
        $settingsUrl = self::DASHBOARD_URL . '/projekte';
        ?>
        <div class="notice notice-error">
            <p>
                <strong><?php esc_html_e('Deepglot: API key invalid or revoked.', 'deepglot'); ?></strong>
                <?php esc_html_e('The Deepglot server rejects any translation request (HTTP 401). Content that has already been cached will continue to be delivered, but nothing new will be translated. Store a valid API key in the Deepglot settings, then it takes effect immediately.', 'deepglot'); ?>
                <a href="<?php echo esc_url($settingsUrl); ?>" target="_blank" rel="noopener noreferrer">
                    <?php esc_html_e('Check API key in the Deepglot dashboard', 'deepglot'); ?>
                </a>
            </p>
        </div>
        <?php
    }

    /**
     * Without the writer lock, changed translations never reach the site and
     * nothing else would say so (#476). The next granted lock clears it.
     */
    public function maybeRenderBlockedLockNotice(): void
    {
        if (!current_user_can('manage_options') || ($since = WriterLock::blockedSince()) === null) {
            return;
        }

        // A fixed 24 hour time: translations may add their word for "o'clock".
        $when = wp_date((string) get_option('date_format') . ', H:i', $since);
        ?>
        <div class="notice notice-error">
            <p>
                <strong><?php esc_html_e('Deepglot: Changed translations are not being applied.', 'deepglot'); ?></strong>
                <?php
                /* translators: %s: date and time of the first refusal */
                echo esc_html(sprintf(__('Since %s, your server has been refusing the file lock that Deepglot needs for this. Visitors still see the previous texts. Ask your web host to allow file locks in the uploads folder.', 'deepglot'), $when));
                ?>
            </p>
        </div>
        <?php
    }

    /**
     * Surfaces an exhausted monthly word quota to operators (issue #148).
     *
     * The Client sets the `deepglot_quota_exhausted` transient whenever the
     * backend answers a translation request with HTTP 402. Without this notice
     * the failure is invisible — new content silently stays untranslated while
     * the status card still reports "connected" (the tiny connection ping fits
     * within any remaining quota). The transient's 1-hour TTL clears the notice
     * on its own once translations succeed again.
     */
    public function maybeRenderQuotaNotice(): void
    {
        if (!current_user_can('manage_options') || !get_transient('deepglot_quota_exhausted')) {
            return;
        }

        $dashboardUrl = self::DASHBOARD_URL . '/abonnement';
        ?>
        <div class="notice notice-warning">
            <p>
                <strong><?php esc_html_e('Deepglot: Monthly word limit reached.', 'deepglot'); ?></strong>
                <?php esc_html_e('Content that has already been translated will continue to be delivered, but new or changed text will remain in the source language until the quota is reset or increased.', 'deepglot'); ?>
                <a href="<?php echo esc_url($dashboardUrl); ?>" target="_blank" rel="noopener noreferrer">
                    <?php esc_html_e('Check quota in the Deepglot dashboard', 'deepglot'); ?>
                </a>
            </p>
        </div>
        <?php
    }

    public function registerMenu(): void
    {
        add_options_page(
            __('Deepglot', 'deepglot'),
            __('Deepglot', 'deepglot'),
            'manage_options',
            'deepglot',
            [$this, 'render']
        );
    }

    public function registerSettings(): void
    {
        register_setting('deepglot', Options::OPTION_KEY, [$this->options, 'sanitize']);
    }

    public function enqueueStyles(string $hook): void
    {
        if ($hook !== 'settings_page_deepglot') {
            return;
        }
        // Inline styles keep the plugin dependency-free.
        add_action('admin_head', [$this, 'printStyles']);
        wp_enqueue_script(
            'deepglot-switcher-editor',
            DEEPGLOT_PLUGIN_URL . 'assets/js/switcher-editor.js',
            [],
            DEEPGLOT_PLUGIN_VERSION,
            true
        );
    }

    public function printStyles(): void
    {
        ?>
        <style>
        /* ── Deepglot Admin Styles ── */
        #deepglot-wrap { max-width: 760px; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
        #deepglot-wrap h1 { display: flex; align-items: center; gap: 10px; font-size: 1.5rem; margin-bottom: 0; }
        #deepglot-wrap .dg-logo { width: 32px; height: 32px; display: block; object-fit: contain; flex-shrink: 0; }

        /* Status badge */
        .dg-status { display: inline-flex; align-items: center; gap: 6px; padding: 4px 12px; border-radius: 999px; font-size: 12px; font-weight: 600; margin-left: 4px; }
        .dg-status.active { background: #dcfce7; color: #166534; }
        .dg-status.inactive,
        .dg-status.invalid { background: #fee2e2; color: #991b1b; }
        .dg-status.unconfigured { background: #fef3c7; color: #92400e; }

        /* Setup wizard */
        .dg-wizard { background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; padding: 28px 32px; margin: 20px 0; }
        .dg-wizard-header { margin-bottom: 24px; }
        .dg-wizard-header h2 { margin: 0 0 6px; font-size: 1.1rem; color: #111827; }
        .dg-wizard-header p { margin: 0; color: #6b7280; font-size: 0.875rem; }
        .dg-steps { display: flex; flex-direction: column; gap: 0; margin-bottom: 28px; }
        .dg-step { display: flex; gap: 16px; padding: 18px 0; border-bottom: 1px solid #f3f4f6; }
        .dg-step:last-child { border-bottom: none; }
        .dg-step-num { flex-shrink: 0; width: 28px; height: 28px; border-radius: 50%; background: #d92f19; color: #fff; font-size: 13px; font-weight: 700; display: flex; align-items: center; justify-content: center; margin-top: 2px; }
        .dg-step-num.done { background: #16a34a; }
        .dg-step-body { flex: 1; }
        .dg-step-body h3 { margin: 0 0 6px; font-size: 0.9375rem; color: #111827; }
        .dg-step-body p { margin: 0 0 12px; color: #6b7280; font-size: 0.875rem; line-height: 1.5; }

        /* Form elements */
        .dg-field { margin-bottom: 14px; }
        .dg-field label { display: block; font-size: 13px; font-weight: 600; color: #374151; margin-bottom: 5px; }
        .dg-field input[type="text"],
        .dg-field input[type="url"],
        .dg-field input[type="password"] { width: 100%; max-width: 460px; padding: 8px 12px; border: 1px solid #d1d5db; border-radius: 6px; font-size: 13px; font-family: monospace; color: #111827; }
        .dg-field input:focus { outline: none; border-color: #f03b22; box-shadow: 0 0 0 2px rgba(240,59,34,.15); }
        .dg-field input[readonly] { background: #f3f4f6; color: #6b7280; cursor: not-allowed; }
        .dg-field .description { margin: 5px 0 0; font-size: 12px; color: #9ca3af; }
        .dg-lang-row { display: flex; gap: 10px; align-items: flex-start; flex-wrap: wrap; }
        .dg-lang-row .dg-field { flex: 1; min-width: 140px; }

        /* Buttons */
        .dg-btn-primary { background: #d92f19; color: #fff; border: none; padding: 9px 20px; border-radius: 7px; font-size: 13px; font-weight: 600; cursor: pointer; display: inline-flex; align-items: center; gap: 6px; }
        .dg-btn-primary:hover { background: #c62812; }
        .dg-btn-outline { background: transparent; color: #c62812; border: 1.5px solid #f03b22; padding: 8px 18px; border-radius: 7px; font-size: 13px; font-weight: 600; cursor: pointer; text-decoration: none; display: inline-flex; align-items: center; gap: 6px; }
        .dg-btn-outline:hover { background: #fff0ec; color: #c62812; border-color: #c62812; }

        /* Alert */
        .dg-alert { padding: 12px 16px; border-radius: 8px; font-size: 13px; margin-bottom: 16px; }
        .dg-alert.success { background: #f0fdf4; border: 1px solid #bbf7d0; color: #166534; }
        .dg-alert.warning { background: #fffbeb; border: 1px solid #fde68a; color: #92400e; }
        .dg-alert.info { background: #eff6ff; border: 1px solid #bfdbfe; color: #1e40af; }

        /* Toggle */
        .dg-toggle-row { display: flex; align-items: center; gap: 12px; }
        .dg-toggle-row label { font-size: 13px; color: #374151; cursor: pointer; }
        input[type="checkbox"].dg-toggle { width: 36px; height: 20px; appearance: none; background: #d1d5db; border-radius: 10px; cursor: pointer; position: relative; transition: background .2s; }
        input[type="checkbox"].dg-toggle:checked { background: #f03b22; }
        input[type="checkbox"].dg-toggle:disabled { opacity: .65; cursor: not-allowed; }
        input[type="checkbox"].dg-toggle::after { content: ''; position: absolute; top: 2px; left: 2px; width: 16px; height: 16px; background: #fff; border-radius: 50%; transition: left .2s; box-shadow: 0 1px 3px rgba(0,0,0,.2); }
        input[type="checkbox"].dg-toggle:checked::after { left: 18px; }

        /* Advanced section */
        .dg-advanced-toggle { font-size: 12px; color: #6b7280; cursor: pointer; margin-top: 8px; display: inline-flex; align-items: center; gap: 4px; }
        .dg-advanced-toggle:hover { color: #c62812; }
        .dg-advanced { display: none; margin-top: 14px; padding-top: 14px; border-top: 1px dashed #e5e7eb; }
        .dg-advanced.open { display: block; }
        .dg-advanced textarea { width: 100%; max-width: 460px; padding: 8px 12px; border: 1px solid #d1d5db; border-radius: 6px; font-size: 12px; font-family: monospace; color: #374151; resize: vertical; }

        /* Footer actions */
        .dg-actions { display: flex; gap: 10px; align-items: center; padding-top: 4px; }
        .dg-help { font-size: 12px; color: #9ca3af; margin-top: 8px; }
        .dg-help a { color: #c62812; text-decoration: none; }
        .dg-sync-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; margin: 16px 0; }
        .dg-sync-metric { border: 1px solid #e5e7eb; border-radius: 8px; padding: 10px; background: #f9fafb; }
        .dg-sync-metric strong { display: block; font-size: 18px; color: #111827; }
        .dg-sync-metric span { font-size: 11px; color: #6b7280; }
        @media (max-width: 640px) { .dg-sync-grid { grid-template-columns: 1fr 1fr; } }

        /* Switcher section */
        .dg-section-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 14px 20px; max-width: 460px; }
        .dg-section-grid .dg-field { margin-bottom: 0; }
        .dg-section-grid select { width: 100%; padding: 8px 10px; border: 1px solid #d1d5db; border-radius: 6px; font-size: 13px; }

        /* Drag-and-drop sortable list */
        .dg-sortable { list-style: none; padding: 0; margin: 8px 0 0; max-width: 460px; }
        .dg-sortable-item {
            display: flex; align-items: center; gap: 10px;
            padding: 10px 14px;
            background: #f9fafb;
            border: 1px solid #e5e7eb;
            border-radius: 8px;
            margin-bottom: 6px;
            cursor: grab;
            user-select: none;
            font-size: 13px;
            transition: background .12s, border-color .12s;
        }
        .dg-sortable-item:hover { background: #f3f4f6; }
        .dg-sortable-item.dragging { opacity: 0.4; cursor: grabbing; }
        .dg-sortable-item.drag-over { border-color: #f03b22; background: #fff0ec; }
        .dg-drag-handle { color: #9ca3af; font-size: 14px; line-height: 1; }
        .dg-sortable-label { font-weight: 600; color: #111827; letter-spacing: 0.5px; }
        .dg-sortable-native { color: #6b7280; font-weight: 400; margin-left: 4px; }

        /* Independent switcher instances + same-origin visual picker */
        .dg-switcher-templates { display: flex; gap: 8px; flex-wrap: wrap; margin: 10px 0 16px; }
        .dg-switcher-instance { border: 1px solid #dbeafe; background: #f8fafc; border-radius: 10px; padding: 16px; margin: 12px 0; }
        .dg-switcher-instance__header { display: flex; justify-content: space-between; gap: 12px; align-items: center; margin-bottom: 12px; }
        .dg-switcher-instance__header strong { color: #1e3a8a; }
        .dg-switcher-preview { width: 100%; min-height: 280px; border: 1px solid #cbd5e1; border-radius: 8px; background: #fff; margin-top: 8px; }
        .dg-switcher-instance.is-selecting .dg-switcher-preview { outline: 3px solid rgba(240,59,34,.3); }
        .dg-switcher-instance textarea { width: 100%; min-height: 70px; font-family: monospace; }
        </style>
        <?php
    }

    public function render(): void
    {
        if (!current_user_can('manage_options')) {
            return;
        }

        $settings   = $this->options->all();
        // A key the backend rejects with 401 is not a working setup, however
        // complete the form looks — reporting "Active" here is what hid a live
        // outage from the operator (#245). $isSetup keeps
        // meaning "a key is stored", so an existing site stays on the compact
        // form instead of dropping back into first-time onboarding copy.
        $keyInvalid = Client::hasInvalidApiKeyMarkerFor($this->options);
        $isSetup    = !empty($settings['api_key']);
        $isEnabled  = !empty($settings['enabled']);
        $hasSaasProjectSnapshot = $isSetup && $this->options->getSaasProjectVersion() !== '';
        $optKey     = Options::OPTION_KEY;
        $dashUrl    = self::DASHBOARD_URL;

        if ($keyInvalid) {
            $statusClass = 'invalid';
            $statusLabel = __('Invalid API key', 'deepglot');
        } elseif ($isEnabled && $isSetup) {
            $statusClass = 'active';
            $statusLabel = __('Active', 'deepglot');
        } elseif ($isSetup) {
            $statusClass = 'inactive';
            $statusLabel = __('Disabled', 'deepglot');
        } else {
            $statusClass = 'unconfigured';
            $statusLabel = __('Setup required', 'deepglot');
        }
        ?>
        <div class="wrap" id="deepglot-wrap">
            <h1>
                <img
                    class="dg-logo"
                    src="<?php echo esc_url(DEEPGLOT_PLUGIN_URL . 'assets/images/deepglot-mark.png'); ?>"
                    width="32"
                    height="32"
                    alt=""
                >
                Deepglot
                <span class="dg-status <?php echo esc_attr($statusClass); ?>">
                    <?php echo esc_html($statusLabel); ?>
                </span>
            </h1>

            <?php settings_errors('deepglot_settings'); ?>

            <?php if (!$isSetup) : ?>
                <!-- ── SETUP WIZARD (first-time) ── -->
                <div class="dg-alert info" style="margin-top:16px;">
                    <?php esc_html_e('Welcome to Deepglot! Follow the three steps below to enable translation on your website.', 'deepglot'); ?>
                </div>
            <?php endif; ?>

            <form method="post" action="options.php">
                <?php settings_fields('deepglot'); ?>

                <div class="dg-wizard">

                    <?php if (!$isSetup) : ?>
                    <div class="dg-wizard-header">
                        <h2><?php esc_html_e('Set up Deepglot', 'deepglot'); ?></h2>
                        <p><?php esc_html_e('You only need an API key from the Deepglot dashboard. Setup takes less than two minutes.', 'deepglot'); ?></p>
                    </div>
                    <?php endif; ?>

                    <div class="dg-steps">

                        <!-- Step 1: API-Key -->
                        <div class="dg-step">
                            <div class="dg-step-num <?php echo $isSetup && !$keyInvalid ? 'done' : ''; ?>">
                                <?php echo $isSetup && !$keyInvalid ? '✓' : '1'; ?>
                            </div>
                            <div class="dg-step-body">
                                <h3><?php esc_html_e('Enter API key', 'deepglot'); ?></h3>
                                <?php if ($keyInvalid) : ?>
                                <p style="margin:0 0 12px; font-size:12px; color:#991b1b; font-weight:600;">
                                    <?php esc_html_e('The stored API key is rejected by the Deepglot server (HTTP 401). No new content is currently being translated - enter a valid key and save.', 'deepglot'); ?>
                                </p>
                                <?php endif; ?>
                                <?php if (!$isSetup) : ?>
                                <p>
                                    <?php esc_html_e('Create a free account on deepglot.ai, create a project for your website and copy the API key.', 'deepglot'); ?>
                                    <br>
                                    <a href="<?php echo esc_url($dashUrl . '/projects/new'); ?>" target="_blank" rel="noopener" class="dg-btn-outline" style="margin-top:10px; display:inline-flex;">
                                        ↗ <?php esc_html_e('Go to dashboard – create API key', 'deepglot'); ?>
                                    </a>
                                </p>
                                <?php endif; ?>
                                <div class="dg-field">
                                    <label for="dg_api_key"><?php esc_html_e('API key', 'deepglot'); ?></label>
                                    <input
                                        id="dg_api_key"
                                        type="text"
                                        name="<?php echo esc_attr($optKey); ?>[api_key]"
                                        value="<?php echo esc_attr($settings['api_key']); ?>"
                                        placeholder="dg_live_..."
                                        autocomplete="off"
                                        spellcheck="false"
                                    />
                                    <p class="description">
                                        <?php esc_html_e('You can find the full key under Settings → API keys in your Deepglot project.', 'deepglot'); ?>
                                    </p>
                                </div>
                                <div class="dg-field">
                                    <label for="dg_api_base_url"><?php esc_html_e('Backend URL', 'deepglot'); ?></label>
                                    <input
                                        id="dg_api_base_url"
                                        type="url"
                                        name="<?php echo esc_attr($optKey); ?>[api_base_url]"
                                        value="<?php echo esc_attr($settings['api_base_url']); ?>"
                                    />
                                    <p class="description">
                                        <?php esc_html_e('Default: https://deepglot.ai/api – change only for self-hosting.', 'deepglot'); ?>
                                    </p>
                                </div>
                            </div>
                        </div>

                        <!-- Step 2: Languages -->
                        <div class="dg-step">
                            <div class="dg-step-num <?php echo $isSetup ? 'done' : '2'; ?>">
                                <?php echo $isSetup ? '✓' : '2'; ?>
                            </div>
                            <div class="dg-step-body">
                                <h3><?php esc_html_e('Configure languages', 'deepglot'); ?></h3>
                                <?php if (!$isSetup) : ?>
                                <p><?php esc_html_e('Specify the original language and the desired translation languages.', 'deepglot'); ?></p>
                                <?php endif; ?>
                                <?php if ($hasSaasProjectSnapshot) : ?>
                                <p id="dg_saas_project_ownership" class="description">
                                    <?php esc_html_e('The source language, target languages, and automatic redirect are managed in the Deepglot dashboard and are only displayed here.', 'deepglot'); ?>
                                    <a href="<?php echo esc_url($dashUrl . '/projekte'); ?>" target="_blank" rel="noopener">
                                        <?php esc_html_e('Open project settings', 'deepglot'); ?>
                                    </a>
                                </p>
                                <?php endif; ?>
                                <div class="dg-lang-row">
                                    <div class="dg-field">
                                        <label for="dg_source_lang"><?php esc_html_e('Original language', 'deepglot'); ?></label>
                                        <input
                                            id="dg_source_lang"
                                            type="text"
                                            name="<?php echo esc_attr($optKey); ?>[source_language]"
                                            value="<?php echo esc_attr($settings['source_language']); ?>"
                                            placeholder="de"
                                            style="max-width:90px;"
                                            <?php if ($hasSaasProjectSnapshot) : ?>readonly aria-readonly="true"<?php endif; ?>
                                        />
                                    </div>
                                    <div class="dg-field" style="flex:2;">
                                        <label for="dg_target_langs"><?php esc_html_e('Target languages', 'deepglot'); ?></label>
                                        <input
                                            id="dg_target_langs"
                                            type="text"
                                            name="<?php echo esc_attr($optKey); ?>[target_languages]"
                                            value="<?php echo esc_attr(implode(', ', (array) $settings['target_languages'])); ?>"
                                            placeholder="en, fr, es"
                                            <?php if ($hasSaasProjectSnapshot) : ?>readonly aria-readonly="true"<?php endif; ?>
                                        />
                                        <p class="description"><?php esc_html_e('Comma-separated ISO 639-1 codes, such as en, fr, and it', 'deepglot'); ?></p>
                                    </div>
                                </div>
                            </div>
                        </div>

                        <!-- Step 3: Enable -->
                        <div class="dg-step">
                            <div class="dg-step-num <?php echo $isEnabled ? 'done' : ($isSetup ? '3' : '3'); ?>">
                                <?php echo $isEnabled ? '✓' : '3'; ?>
                            </div>
                            <div class="dg-step-body">
                                <h3><?php esc_html_e('Enable translation', 'deepglot'); ?></h3>
                                <?php if (!$isSetup) : ?>
                                <p><?php esc_html_e('Once API key and languages are saved, enable automatic translation here.', 'deepglot'); ?></p>
                                <?php endif; ?>
                                <div class="dg-toggle-row">
                                    <input
                                        type="checkbox"
                                        id="dg_enabled"
                                        name="<?php echo esc_attr($optKey); ?>[enabled]"
                                        value="1"
                                        class="dg-toggle"
                                        <?php checked(!empty($settings['enabled'])); ?>
                                    />
                                    <label for="dg_enabled">
                                        <?php esc_html_e('Activate Deepglot for all frontend requests', 'deepglot'); ?>
                                    </label>
                                </div>
                                <?php if ($isEnabled && $keyInvalid) : ?>
                                    <p style="margin:10px 0 0; font-size:12px; color:#991b1b; font-weight:600;">
                                        <?php esc_html_e('Translation is enabled but stalled: the API key is rejected.', 'deepglot'); ?>
                                    </p>
                                <?php elseif ($isEnabled) : ?>
                                    <p style="margin:10px 0 0; font-size:12px; color:#16a34a; font-weight:600;">
                                        ✓ <?php
                                            $langList = implode(', ', array_map('strtoupper', (array) $settings['target_languages']));
                                            printf(
                                                /* translators: %1$s: source language, %2$s: target languages */
                                                esc_html__('Active – pages are translated from %1$s to %2$s at /%3$s/your-page/', 'deepglot'),
                                                esc_html(strtoupper($settings['source_language'])),
                                                esc_html($langList),
                                                esc_html($settings['target_languages'][0] ?? 'en')
                                            );
                                        ?>
                                    </p>
                                <?php endif; ?>

                                <!-- Optional browser-language redirect -->
                                <div class="dg-toggle-row" style="margin-top:14px;">
                                    <input
                                        type="checkbox"
                                        id="dg_auto_redirect"
                                        name="<?php echo esc_attr($optKey); ?>[auto_redirect]"
                                        value="1"
                                        class="dg-toggle"
                                        <?php checked(!empty($settings['auto_redirect'])); ?>
                                        <?php if ($hasSaasProjectSnapshot) : ?>disabled aria-disabled="true"<?php endif; ?>
                                    />
                                    <?php if ($hasSaasProjectSnapshot) : ?>
                                    <input
                                        type="hidden"
                                        id="dg_auto_redirect_mirror"
                                        name="<?php echo esc_attr($optKey); ?>[auto_redirect]"
                                        value="<?php echo !empty($settings['auto_redirect']) ? '1' : '0'; ?>"
                                    />
                                    <?php endif; ?>
                                    <label for="dg_auto_redirect">
                                        <?php esc_html_e('Automatically redirect visitors based on browser language (optional)', 'deepglot'); ?>
                                    </label>
                                </div>
                            </div>
                        </div>

                    </div><!-- /.dg-steps -->

                    <!-- Advanced / Exclusions -->
                    <span class="dg-advanced-toggle" onclick="var el=document.getElementById('dg-advanced');el.classList.toggle('open');this.textContent=el.classList.contains('open')?'▲ <?php echo esc_js(__('Hide advanced settings', 'deepglot')); ?>':'▼ <?php echo esc_js(__('Show advanced settings', 'deepglot')); ?>';">
                        ▼ <?php esc_html_e('Show advanced settings', 'deepglot'); ?>
                    </span>
                    <div id="dg-advanced" class="dg-advanced">
                        <div class="dg-field">
                            <label for="dg_exclude_urls"><?php esc_html_e('Excluded URLs', 'deepglot'); ?></label>
                            <textarea id="dg_exclude_urls" name="<?php echo esc_attr($optKey); ?>[exclude_urls]" rows="4" placeholder="/kontakt&#10;/impressum"><?php echo esc_textarea($settings['exclude_urls']); ?></textarea>
                            <p class="description"><?php esc_html_e('One URL or pattern per line.', 'deepglot'); ?></p>
                        </div>
                        <div class="dg-field">
                            <label for="dg_routing_mode"><?php esc_html_e('Routing mode', 'deepglot'); ?></label>
                            <select id="dg_routing_mode" name="<?php echo esc_attr($optKey); ?>[routing_mode]" style="min-width:220px;">
                                <option value="PATH_PREFIX" <?php selected(($settings['routing_mode'] ?? 'PATH_PREFIX'), 'PATH_PREFIX'); ?>>
                                    <?php esc_html_e('Path prefix (/en/my-page)', 'deepglot'); ?>
                                </option>
                                <option value="SUBDOMAIN" <?php selected(($settings['routing_mode'] ?? 'PATH_PREFIX'), 'SUBDOMAIN'); ?>>
                                    <?php esc_html_e('Subdomains (en.example.com)', 'deepglot'); ?>
                                </option>
                            </select>
                            <p class="description"><?php esc_html_e('Path prefix remains the default. For subdomains, each active target language needs a host.', 'deepglot'); ?></p>
                        </div>
                        <div class="dg-field">
                            <label for="dg_domain_mappings"><?php esc_html_e('Domain mappings', 'deepglot'); ?></label>
                            <textarea id="dg_domain_mappings" name="<?php echo esc_attr($optKey); ?>[domain_mappings]" rows="4" placeholder="en=en.example.com&#10;fr=fr.example.com"><?php
                                $mappingLines = [];
                                foreach ((array) ($settings['domain_mappings'] ?? []) as $lang => $host) {
                                    $mappingLines[] = $lang . '=' . $host;
                                }
                                echo esc_textarea(implode("\n", $mappingLines));
                            ?></textarea>
                            <p class="description"><?php esc_html_e('Format: language-code=host, one mapping per line.', 'deepglot'); ?></p>
                        </div>
                        <div class="dg-toggle-row" style="margin-top:14px;">
                            <input
                                type="checkbox"
                                id="dg_translate_emails"
                                name="<?php echo esc_attr($optKey); ?>[translate_emails]"
                                value="1"
                                class="dg-toggle"
                                <?php checked(!empty($settings['translate_emails'])); ?>
                            />
                            <label for="dg_translate_emails">
                                <?php esc_html_e('Translate WooCommerce and wp_mail emails', 'deepglot'); ?>
                            </label>
                        </div>
                        <div class="dg-toggle-row" style="margin-top:14px;">
                            <input
                                type="checkbox"
                                id="dg_translate_search"
                                name="<?php echo esc_attr($optKey); ?>[translate_search]"
                                value="1"
                                class="dg-toggle"
                                <?php checked(!empty($settings['translate_search'])); ?>
                            />
                            <label for="dg_translate_search">
                                <?php esc_html_e('Run searches in the visitor’s language', 'deepglot'); ?>
                            </label>
                        </div>
                        <div class="dg-toggle-row" style="margin-top:14px;">
                            <input
                                type="checkbox"
                                id="dg_translate_amp"
                                name="<?php echo esc_attr($optKey); ?>[translate_amp]"
                                value="1"
                                class="dg-toggle"
                                <?php checked(!empty($settings['translate_amp'])); ?>
                            />
                            <label for="dg_translate_amp">
                                <?php esc_html_e('Translate AMP pages', 'deepglot'); ?>
                            </label>
                        </div>
                        <div class="dg-toggle-row" style="margin-top:14px;">
                            <input
                                type="checkbox"
                                id="dg_enable_dynamic_translation"
                                name="<?php echo esc_attr($optKey); ?>[enable_dynamic_translation]"
                                value="1"
                                class="dg-toggle"
                                <?php checked(!empty($settings['enable_dynamic_translation'])); ?>
                            />
                            <label for="dg_enable_dynamic_translation">
                                <?php esc_html_e('Translate dynamically loaded content (AJAX, infinite scroll, SPA)', 'deepglot'); ?>
                            </label>
                        </div>
                        <div class="dg-field">
                            <label for="dg_exclude_selectors"><?php esc_html_e('Excluded CSS selectors', 'deepglot'); ?></label>
                            <textarea id="dg_exclude_selectors" name="<?php echo esc_attr($optKey); ?>[exclude_selectors]" rows="4" placeholder=".no-translate&#10;#sidebar"><?php echo esc_textarea($settings['exclude_selectors']); ?></textarea>
                            <p class="description"><?php esc_html_e('One CSS class, ID or selector per line.', 'deepglot'); ?></p>
                        </div>
                    </div>

                </div><!-- /.dg-wizard (main) -->

                <?php
                // ---------------------------------------------------------------
                // Sprachumschalter / Language switcher appearance section
                // ---------------------------------------------------------------
                $allLangs = array_values(array_unique(array_merge(
                    [(string) ($settings['source_language'] ?? 'de')],
                    (array) ($settings['target_languages'] ?? [])
                )));
                $storedOrder = (array) ($settings['switcher_language_order'] ?? []);
                $orderedLangs = [];
                foreach ($storedOrder as $lang) {
                    if (in_array($lang, $allLangs, true) && !in_array($lang, $orderedLangs, true)) {
                        $orderedLangs[] = $lang;
                    }
                }
                foreach ($allLangs as $lang) {
                    if (!in_array($lang, $orderedLangs, true)) {
                        $orderedLangs[] = $lang;
                    }
                }
                $nativeLabels = [
                    'de' => 'Deutsch', 'en' => 'English', 'fr' => 'Français', 'es' => 'Español',
                    'it' => 'Italiano', 'pt' => 'Português', 'nl' => 'Nederlands', 'pl' => 'Polski',
                    'ru' => 'Русский', 'ja' => '日本語', 'zh' => '中文', 'ar' => 'العربية',
                ];
                ?>
                <div class="dg-wizard" style="margin-top:20px;">
                    <div class="dg-wizard-header">
                        <h2><?php esc_html_e('Language switcher settings', 'deepglot'); ?></h2>
                        <p><?php esc_html_e('How and where should the language switcher appear on your website?', 'deepglot'); ?></p>
                    </div>

                    <div class="dg-toggle-row">
                        <input
                            type="checkbox"
                            id="dg_switcher_auto_inject"
                            name="<?php echo esc_attr($optKey); ?>[switcher_auto_inject]"
                            value="1"
                            class="dg-toggle"
                            <?php checked(!empty($settings['switcher_auto_inject'])); ?>
                        />
                        <label for="dg_switcher_auto_inject">
                            <?php esc_html_e('Automatically add the language switcher to the page footer', 'deepglot'); ?>
                        </label>
                    </div>

                    <div class="dg-field" style="margin-top:14px;">
                        <label for="dg_switcher_name"><?php esc_html_e('Name', 'deepglot'); ?></label>
                        <input id="dg_switcher_name" type="text" name="<?php echo esc_attr($optKey); ?>[switcher_name]" value="<?php echo esc_attr((string) ($settings['switcher_name'] ?? 'Standard')); ?>" maxlength="100" />
                    </div>
                    <div class="dg-toggle-row" style="margin-top:12px;">
                        <input id="dg_switcher_enabled" type="checkbox" class="dg-toggle" name="<?php echo esc_attr($optKey); ?>[switcher_enabled]" value="1" <?php checked(!empty($settings['switcher_enabled'])); ?> />
                        <label for="dg_switcher_enabled"><?php esc_html_e('Activate instance', 'deepglot'); ?></label>
                    </div>
                    <div class="dg-field" style="margin-top:12px;">
                        <label for="dg_switcher_selector"><?php esc_html_e('DOM target for automatic placement', 'deepglot'); ?></label>
                        <input id="dg_switcher_selector" type="text" name="<?php echo esc_attr($optKey); ?>[switcher_selector]" value="<?php echo esc_attr((string) ($settings['switcher_selector'] ?? '')); ?>" maxlength="<?php echo esc_attr((string) Options::SWITCHER_SELECTOR_MAX_LEN); ?>" placeholder="#site-header > nav.primary" />
                    </div>
                    <p class="description" style="margin-top:4px;">
                        <?php esc_html_e('Alternatively: Shortcode [deepglot_switcher] or PHP do_action(\'deepglot_language_switcher\') in your theme.', 'deepglot'); ?>
                    </p>

                    <div class="dg-section-grid" style="margin-top:18px;">
                        <div class="dg-field">
                            <label for="dg_switcher_style"><?php esc_html_e('Presentation', 'deepglot'); ?></label>
                            <select id="dg_switcher_style" name="<?php echo esc_attr($optKey); ?>[switcher_default_style]">
                                <option value="list" <?php selected(($settings['switcher_default_style'] ?? 'list'), 'list'); ?>>
                                    <?php esc_html_e('Inline list', 'deepglot'); ?>
                                </option>
                                <option value="dropdown" <?php selected(($settings['switcher_default_style'] ?? 'list'), 'dropdown'); ?>>
                                    <?php esc_html_e('Dropdown', 'deepglot'); ?>
                                </option>
                            </select>
                        </div>

                        <div class="dg-field">
                            <label for="dg_switcher_flag"><?php esc_html_e('Flag style', 'deepglot'); ?></label>
                            <select id="dg_switcher_flag" name="<?php echo esc_attr($optKey); ?>[switcher_flag_style]">
                                <option value="rectangle_mat" <?php selected(($settings['switcher_flag_style'] ?? 'rectangle_mat'), 'rectangle_mat'); ?>>
                                    <?php esc_html_e('Rectangular, matte', 'deepglot'); ?>
                                </option>
                                <option value="rectangle_glossy" <?php selected(($settings['switcher_flag_style'] ?? 'rectangle_mat'), 'rectangle_glossy'); ?>>
                                    <?php esc_html_e('Rectangular, shiny', 'deepglot'); ?>
                                </option>
                                <option value="circle_mat" <?php selected(($settings['switcher_flag_style'] ?? 'rectangle_mat'), 'circle_mat'); ?>>
                                    <?php esc_html_e('Circle, matte', 'deepglot'); ?>
                                </option>
                                <option value="circle_glossy" <?php selected(($settings['switcher_flag_style'] ?? 'rectangle_mat'), 'circle_glossy'); ?>>
                                    <?php esc_html_e('Circle, shiny', 'deepglot'); ?>
                                </option>
                                <option value="none" <?php selected(($settings['switcher_flag_style'] ?? 'rectangle_mat'), 'none'); ?>>
                                    <?php esc_html_e('Without a flag', 'deepglot'); ?>
                                </option>
                            </select>
                        </div>

                        <div class="dg-field">
                            <label for="dg_switcher_label_format"><?php esc_html_e('Language label', 'deepglot'); ?></label>
                            <select id="dg_switcher_label_format" name="<?php echo esc_attr($optKey); ?>[switcher_label_format]">
                                <option value="full_name" <?php selected(($settings['switcher_label_format'] ?? 'full_name'), 'full_name'); ?>>
                                    <?php esc_html_e('Full name ("English")', 'deepglot'); ?>
                                </option>
                                <option value="iso_code" <?php selected(($settings['switcher_label_format'] ?? 'full_name'), 'iso_code'); ?>>
                                    <?php esc_html_e('ISO code ("EN")', 'deepglot'); ?>
                                </option>
                            </select>
                        </div>

                        <div class="dg-field">
                            <label for="dg_switcher_responsive"><?php esc_html_e('Display device', 'deepglot'); ?></label>
                            <select id="dg_switcher_responsive" name="<?php echo esc_attr($optKey); ?>[switcher_responsive_hide]">
                                <option value="none" <?php selected(($settings['switcher_responsive_hide'] ?? 'none'), 'none'); ?>>
                                    <?php esc_html_e('Show on all devices', 'deepglot'); ?>
                                </option>
                                <option value="mobile" <?php selected(($settings['switcher_responsive_hide'] ?? 'none'), 'mobile'); ?>>
                                    <?php esc_html_e('Desktop only (hide on mobile)', 'deepglot'); ?>
                                </option>
                                <option value="desktop" <?php selected(($settings['switcher_responsive_hide'] ?? 'none'), 'desktop'); ?>>
                                    <?php esc_html_e('Mobile only (hide on desktop)', 'deepglot'); ?>
                                </option>
                            </select>
                        </div>

                        <div class="dg-field">
                            <label for="dg_switcher_breakpoint"><?php esc_html_e('Mobile breakpoint (px)', 'deepglot'); ?></label>
                            <input
                                id="dg_switcher_breakpoint"
                                type="number"
                                min="320"
                                max="1920"
                                step="1"
                                name="<?php echo esc_attr($optKey); ?>[switcher_responsive_breakpoint]"
                                value="<?php echo esc_attr((string) ($settings['switcher_responsive_breakpoint'] ?? 768)); ?>"
                                style="width:120px; padding:8px 10px; border:1px solid #d1d5db; border-radius:6px; font-size:13px;"
                            />
                            <p class="description" style="margin-top:4px; font-size:12px;">
                                <?php esc_html_e('Default: 768 px. Below this width, a device is treated as mobile.', 'deepglot'); ?>
                            </p>
                        </div>

                        <div class="dg-field">
                            <label for="dg_switcher_position"><?php esc_html_e('Position on the page', 'deepglot'); ?></label>
                            <select id="dg_switcher_position" name="<?php echo esc_attr($optKey); ?>[switcher_position]">
                                <option value="inline" <?php selected(($settings['switcher_position'] ?? 'inline'), 'inline'); ?>>
                                    <?php esc_html_e('Inline (at the embedded location)', 'deepglot'); ?>
                                </option>
                                <option value="fixed-bottom-right" <?php selected(($settings['switcher_position'] ?? 'inline'), 'fixed-bottom-right'); ?>>
                                    <?php esc_html_e('Floating: bottom right', 'deepglot'); ?>
                                </option>
                                <option value="fixed-bottom-left" <?php selected(($settings['switcher_position'] ?? 'inline'), 'fixed-bottom-left'); ?>>
                                    <?php esc_html_e('Floating: bottom left', 'deepglot'); ?>
                                </option>
                                <option value="fixed-top-right" <?php selected(($settings['switcher_position'] ?? 'inline'), 'fixed-top-right'); ?>>
                                    <?php esc_html_e('Floating: top right', 'deepglot'); ?>
                                </option>
                                <option value="fixed-top-left" <?php selected(($settings['switcher_position'] ?? 'inline'), 'fixed-top-left'); ?>>
                                    <?php esc_html_e('Floating: top left', 'deepglot'); ?>
                                </option>
                            </select>
                            <p class="description" style="margin-top:4px; font-size:12px;">
                                <?php esc_html_e('Floating pins the switcher to a corner using position: fixed. Combined with automatic placement, this matches the default Weglot behavior.', 'deepglot'); ?>
                            </p>
                        </div>

                        <div class="dg-field" style="display:flex; align-items:flex-end;">
                            <div class="dg-toggle-row" style="margin-bottom:6px;">
                                <input
                                    type="checkbox"
                                    id="dg_switcher_show_label"
                                    name="<?php echo esc_attr($optKey); ?>[switcher_show_label]"
                                    value="1"
                                    class="dg-toggle"
                                    <?php checked(!empty($settings['switcher_show_label'])); ?>
                                />
                                <label for="dg_switcher_show_label">
                                    <?php esc_html_e('Show language label', 'deepglot'); ?>
                                </label>
                            </div>
                        </div>
                    </div>

                    <div class="dg-field" style="margin-top:18px;">
                        <label><?php esc_html_e('Order of languages', 'deepglot'); ?></label>
                        <ul id="dg-switcher-order" class="dg-sortable">
                            <?php foreach ($orderedLangs as $lang) :
                                $native = $nativeLabels[$lang] ?? '';
                            ?>
                                <li class="dg-sortable-item" draggable="true" data-lang="<?php echo esc_attr($lang); ?>">
                                    <span class="dg-drag-handle" aria-hidden="true">⠿</span>
                                    <span class="dg-sortable-label"><?php echo esc_html(strtoupper($lang)); ?></span>
                                    <?php if ($native !== '') : ?>
                                        <span class="dg-sortable-native"><?php echo esc_html($native); ?></span>
                                    <?php endif; ?>
                                    <input
                                        type="hidden"
                                        name="<?php echo esc_attr($optKey); ?>[switcher_language_order][]"
                                        value="<?php echo esc_attr($lang); ?>"
                                    >
                                </li>
                            <?php endforeach; ?>
                        </ul>
                        <p class="description"><?php esc_html_e('Rearrange using drag & drop. Works in both Shortcode and auto-inject.', 'deepglot'); ?></p>
                    </div>

                    <div class="dg-field" style="margin-top:18px;">
                        <label><?php esc_html_e('Custom flags by language (optional)', 'deepglot'); ?></label>
                        <?php
                        $customFlags = (array) ($settings['switcher_custom_flags'] ?? []);
                        ?>
                        <table style="border-collapse:collapse; max-width:460px; width:100%;">
                            <?php foreach ($orderedLangs as $lang) :
                                $native = $nativeLabels[$lang] ?? '';
                                $value  = isset($customFlags[$lang]) ? (string) $customFlags[$lang] : '';
                            ?>
                                <tr>
                                    <td style="padding:4px 8px 4px 0; font-size:13px; color:#374151; white-space:nowrap; min-width:90px;">
                                        <strong><?php echo esc_html(strtoupper($lang)); ?></strong>
                                        <?php if ($native !== '') : ?>
                                            <span style="color:#9ca3af; font-weight:400;"><?php echo esc_html($native); ?></span>
                                        <?php endif; ?>
                                    </td>
                                    <td style="padding:4px 0;">
                                        <input
                                            type="text"
                                            name="<?php echo esc_attr($optKey); ?>[switcher_custom_flags][<?php echo esc_attr($lang); ?>]"
                                            value="<?php echo esc_attr($value); ?>"
                                            placeholder="<?php echo esc_attr(__('🇺🇸 or https://example.com/flag.svg', 'deepglot')); ?>"
                                            maxlength="256"
                                            style="width:100%; padding:6px 10px; border:1px solid #d1d5db; border-radius:6px; font-size:13px;"
                                        />
                                    </td>
                                </tr>
                            <?php endforeach; ?>
                        </table>
                        <p class="description" style="margin-top:6px; font-size:12px;">
                            <?php esc_html_e('Leave blank to use the default flag. Enter an emoji (for example, 🇺🇸 for English in the US) or an SVG/PNG URL. CSS special characters are removed automatically.', 'deepglot'); ?>
                        </p>
                    </div>

                    <div class="dg-field" style="margin-top:18px;">
                        <label><?php esc_html_e('Language label', 'deepglot'); ?></label>
                        <?php foreach ($orderedLangs as $lang) : ?>
                            <label style="display:block; margin:6px 0;">
                                <?php echo esc_html(strtoupper($lang)); ?>
                                <input type="text" name="<?php echo esc_attr($optKey); ?>[switcher_custom_names][<?php echo esc_attr($lang); ?>]" value="<?php echo esc_attr((string) (($settings['switcher_custom_names'][$lang] ?? ''))); ?>" maxlength="80" />
                            </label>
                        <?php endforeach; ?>
                    </div>

                    <div class="dg-field" style="margin-top:18px;">
                        <label for="dg_switcher_custom_css"><?php esc_html_e('Custom CSS for the switcher', 'deepglot'); ?></label>
                        <textarea
                            id="dg_switcher_custom_css"
                            name="<?php echo esc_attr($optKey); ?>[switcher_custom_css]"
                            rows="6"
                            style="width:100%; max-width:460px; font-family:monospace; font-size:12px;"
                            placeholder=".deepglot-switcher li a { color: #333; }"
                        ><?php echo esc_textarea((string) ($settings['switcher_custom_css'] ?? '')); ?></textarea>
                        <p class="description"><?php esc_html_e('Inserted in a <style> tag immediately before the switcher. The "<" character is removed to prevent injection of a script tag.', 'deepglot'); ?></p>
                    </div>

                    <?php
                    $previewUrl = add_query_arg('deepglot-switcher-preview', '1', home_url('/'));
                    $savedInstances = array_values(array_filter(
                        $this->options->getSwitcherInstances(),
                        static fn (array $instance): bool => ($instance['id'] ?? '') !== 'default'
                    ));
                    $templateRegistry = SwitcherTemplates::registry();
                    ?>
                    <div class="dg-field" style="margin-top:24px; padding-top:20px; border-top:1px solid #e5e7eb;">
                        <h3><?php esc_html_e('More Switcher instances', 'deepglot'); ?></h3>
                        <p class="description">
                            <?php esc_html_e('Create independent switchers for shortcodes, blocks, widgets, or automatic placement. The existing global switcher remains available as the "default" instance.', 'deepglot'); ?>
                        </p>
                        <div class="dg-switcher-templates" aria-label="<?php esc_attr_e('Switcher templates', 'deepglot'); ?>">
                            <?php foreach ($templateRegistry as $templateId => $template) :
                                $templateConfig = SwitcherTemplates::createInstance(
                                    (string) $templateId,
                                    'new-' . (string) $templateId,
                                    (string) $template['name']
                                );
                                ?>
                                <button
                                    type="button"
                                    class="button deepglot-switcher-template"
                                    data-switcher-template="<?php echo esc_attr(wp_json_encode($templateConfig)); ?>"
                                    title="<?php echo esc_attr((string) $template['description']); ?>"
                                >
                                    + <?php echo esc_html((string) $template['name']); ?>
                                </button>
                            <?php endforeach; ?>
                        </div>

                        <div data-deepglot-instances>
                            <?php foreach ($savedInstances as $index => $instance) : ?>
                                <?php $this->renderSwitcherInstanceEditor($instance, $index, $optKey, $previewUrl); ?>
                            <?php endforeach; ?>
                        </div>

                        <template id="deepglot-switcher-instance-template">
                            <?php
                            $this->renderSwitcherInstanceEditor(
                                SwitcherTemplates::createInstance('classic-dropdown', 'new-switcher', __('New Switcher', 'deepglot')),
                                '__INDEX__',
                                $optKey,
                                $previewUrl
                            );
                            ?>
                        </template>
                    </div>

                <div class="dg-actions" style="margin-top:24px;">
                        <button type="submit" class="dg-btn-primary">
                            <?php esc_html_e('Save settings', 'deepglot'); ?>
                        </button>
                        <a href="<?php echo esc_url($dashUrl); ?>" target="_blank" rel="noopener" class="dg-btn-outline">
                            ↗ Dashboard
                        </a>
                    </div>

                    <p class="dg-help">
                        <?php
                        printf(
                            /* translators: %s: dashboard url */
                            esc_html__('Help & Documentation: %s', 'deepglot'),
                            '<a href="' . esc_url($dashUrl) . '" target="_blank" rel="noopener">' . esc_html($dashUrl) . '</a>'
                        );
                        ?>
                    </p>

                </div><!-- /.dg-wizard -->
            </form>

            <?php $this->renderUrlSyncCard(); ?>

            <script>
            <?php if ($hasSaasProjectSnapshot) : ?>
            (function () {
                var apiKey = document.getElementById('dg_api_key');
                var baseUrl = document.getElementById('dg_api_base_url');
                var sourceLanguage = document.getElementById('dg_source_lang');
                var targetLanguages = document.getElementById('dg_target_langs');
                var autoRedirect = document.getElementById('dg_auto_redirect');
                var autoRedirectMirror = document.getElementById('dg_auto_redirect_mirror');
                var ownershipNotice = document.getElementById('dg_saas_project_ownership');
                if (!apiKey || !baseUrl || !sourceLanguage || !targetLanguages || !autoRedirect || !autoRedirectMirror) return;

                var runtimeApiKey = <?php echo wp_json_encode(trim((string) $settings['api_key'])); ?>;
                var runtimeBaseUrl = <?php echo wp_json_encode(untrailingslashit(trim((string) $settings['api_base_url']))); ?>;
                var runtimeSourceLanguage = <?php echo wp_json_encode((string) $settings['source_language']); ?>;
                var runtimeTargetLanguages = <?php echo wp_json_encode(implode(', ', (array) $settings['target_languages'])); ?>;
                var runtimeAutoRedirect = <?php echo wp_json_encode(!empty($settings['auto_redirect'])); ?>;
                var normalizeBaseUrl = function (value) {
                    return String(value || '').trim().replace(/\/+$/, '');
                };
                var updateSaasOwnedControls = function () {
                    var sameRuntimeIdentity = apiKey.value.trim() === runtimeApiKey
                        && normalizeBaseUrl(baseUrl.value) === runtimeBaseUrl;

                    sourceLanguage.readOnly = sameRuntimeIdentity;
                    targetLanguages.readOnly = sameRuntimeIdentity;
                    autoRedirect.disabled = sameRuntimeIdentity;
                    autoRedirectMirror.disabled = !sameRuntimeIdentity;

                    if (sameRuntimeIdentity) {
                        sourceLanguage.value = runtimeSourceLanguage;
                        targetLanguages.value = runtimeTargetLanguages;
                        autoRedirect.checked = runtimeAutoRedirect;
                        sourceLanguage.setAttribute('aria-readonly', 'true');
                        targetLanguages.setAttribute('aria-readonly', 'true');
                        autoRedirect.setAttribute('aria-disabled', 'true');
                    } else {
                        sourceLanguage.removeAttribute('aria-readonly');
                        targetLanguages.removeAttribute('aria-readonly');
                        autoRedirect.removeAttribute('aria-disabled');
                    }

                    if (ownershipNotice) {
                        ownershipNotice.hidden = !sameRuntimeIdentity;
                    }
                };

                apiKey.addEventListener('input', updateSaasOwnedControls);
                apiKey.addEventListener('change', updateSaasOwnedControls);
                baseUrl.addEventListener('input', updateSaasOwnedControls);
                baseUrl.addEventListener('change', updateSaasOwnedControls);
                updateSaasOwnedControls();
            })();
            <?php endif; ?>
            (function () {
                var list = document.getElementById('dg-switcher-order');
                if (!list) return;
                var dragging = null;

                list.addEventListener('dragstart', function (event) {
                    var item = event.target.closest('.dg-sortable-item');
                    if (!item || !list.contains(item)) return;
                    dragging = item;
                    item.classList.add('dragging');
                    event.dataTransfer.effectAllowed = 'move';
                    // Firefox needs payload on dataTransfer for dragstart to fire.
                    try { event.dataTransfer.setData('text/plain', item.dataset.lang || ''); } catch (e) {}
                });

                list.addEventListener('dragend', function () {
                    if (dragging) dragging.classList.remove('dragging');
                    list.querySelectorAll('.drag-over').forEach(function (el) {
                        el.classList.remove('drag-over');
                    });
                    dragging = null;
                });

                list.addEventListener('dragover', function (event) {
                    event.preventDefault();
                    if (!dragging) return;
                    var target = event.target.closest('.dg-sortable-item');
                    if (!target || target === dragging || !list.contains(target)) return;

                    list.querySelectorAll('.drag-over').forEach(function (el) {
                        el.classList.remove('drag-over');
                    });
                    target.classList.add('drag-over');

                    var rect = target.getBoundingClientRect();
                    var midY = rect.top + rect.height / 2;
                    if (event.clientY < midY) {
                        list.insertBefore(dragging, target);
                    } else {
                        list.insertBefore(dragging, target.nextSibling);
                    }
                });

                list.addEventListener('drop', function (event) {
                    event.preventDefault();
                });
            })();
            </script>
        </div>
        <?php
    }

    private function renderUrlSyncCard(): void
    {
        if ($this->urlSync === null || !$this->options->isConfigured()) {
            return;
        }

        $status = $this->urlSync->status();
        $state = (string) ($status['status'] ?? 'idle');
        $total = (int) ($status['total'] ?? 0);
        $completed = (int) ($status['completed'] ?? 0);
        $failed = (int) ($status['failed'] ?? 0);
        $warming = (int) ($status['warming'] ?? 0);
        $active = in_array($state, [
            'queued', 'running', 'warming', 'backoff_rate_limit', 'paused', 'paused_quota', 'paused_invalid_key',
        ], true);
        $paused = in_array($state, ['paused', 'paused_quota', 'paused_invalid_key'], true);
        $labels = [
            'idle' => __('Not started yet', 'deepglot'),
            'queued' => __('In queue', 'deepglot'),
            'running' => __('Running', 'deepglot'),
            'warming' => __('Translations are being cached', 'deepglot'),
            'backoff_rate_limit' => __('Waiting due to API rate limit', 'deepglot'),
            'paused' => __('Paused', 'deepglot'),
            'paused_quota' => __('Paused: word quota reached', 'deepglot'),
            'paused_invalid_key' => __('Paused: API key invalid', 'deepglot'),
            'completed' => __('Completed', 'deepglot'),
            'completed_with_errors' => __('Completed with errors', 'deepglot'),
            'cancelled' => __('Aborted', 'deepglot'),
        ];
        $noticeKey = 'deepglot_url_sync_notice_' . get_current_user_id();
        $notice = get_transient($noticeKey);
        delete_transient($noticeKey);
        $preview = get_transient($this->urlSyncAdminPreviewKey());
        if (!is_array($preview) || (int) ($preview['expires_at'] ?? 0) < time()) {
            delete_transient($this->urlSyncAdminPreviewKey());
            $preview = null;
        }
        $failedUrls = array_slice(array_values(array_filter(
            (array) ($status['urls'] ?? []),
            static fn($item): bool => is_array($item) && (string) ($item['state'] ?? '') === 'failed'
        )), 0, 50);
        $nextSourceOffset = in_array($state, ['completed', 'completed_with_errors'], true)
            && isset($status['next_source_offset'])
            ? max(0, (int) $status['next_source_offset'])
            : 0;
        ?>
        <section class="dg-wizard" id="deepglot-url-sync" aria-labelledby="deepglot-url-sync-title">
            <div class="dg-wizard-header">
                <h2 id="deepglot-url-sync-title"><?php esc_html_e('URL synchronization', 'deepglot'); ?></h2>
                <p><?php esc_html_e('Opens selected target language pages in a controlled manner in the background. Missing segments end up in the limited translation queue; Bots and an unlimited duration crawl are not used.', 'deepglot'); ?></p>
            </div>

            <?php if (is_array($notice) && !empty($notice['message'])) : ?>
                <div class="dg-alert <?php echo ($notice['type'] ?? '') === 'success' ? 'success' : 'warning'; ?>">
                    <?php echo esc_html((string) $notice['message']); ?>
                </div>
            <?php endif; ?>

            <p>
                <strong><?php esc_html_e('Status:', 'deepglot'); ?></strong>
                <?php echo esc_html($labels[$state] ?? $state); ?>
                <?php if (!empty($status['last_error'])) : ?>
                    · <?php echo esc_html((string) $status['last_error']); ?>
                <?php endif; ?>
            </p>

            <?php if ($total > 0) : ?>
                <div class="dg-sync-grid">
                    <div class="dg-sync-metric"><strong><?php echo esc_html(number_format_i18n($total)); ?></strong><span><?php esc_html_e('URLs total', 'deepglot'); ?></span></div>
                    <div class="dg-sync-metric"><strong><?php echo esc_html(number_format_i18n($completed)); ?></strong><span><?php esc_html_e('Queue processed', 'deepglot'); ?></span></div>
                    <div class="dg-sync-metric"><strong><?php echo esc_html(number_format_i18n($warming)); ?></strong><span><?php esc_html_e('Being cached', 'deepglot'); ?></span></div>
                    <div class="dg-sync-metric"><strong><?php echo esc_html(number_format_i18n($failed)); ?></strong><span><?php esc_html_e('Failed', 'deepglot'); ?></span></div>
                </div>
                <p class="description"><?php esc_html_e('"Processed" confirms completion in the Deepglot queue at the WordPress origin. Afterward, check the public target-language page without sync parameters and manually clear any unsupported full-page cache.', 'deepglot'); ?></p>
            <?php endif; ?>

            <?php if ($failedUrls !== []) : ?>
                <div class="dg-alert warning">
                    <strong><?php esc_html_e('Failed URLs', 'deepglot'); ?></strong>
                    <ul>
                        <?php foreach ($failedUrls as $failedUrl) : ?>
                            <li>
                                <code><?php echo esc_html((string) ($failedUrl['url'] ?? '')); ?></code>
                                <?php if (!empty($failedUrl['last_error'])) : ?>
                                    · <?php echo esc_html((string) $failedUrl['last_error']); ?>
                                <?php endif; ?>
                            </li>
                        <?php endforeach; ?>
                    </ul>
                </div>
            <?php endif; ?>

            <?php if (!$active) : ?>
                <?php if ($failed > 0 && $state === 'completed_with_errors') : ?>
                    <form method="post" action="<?php echo esc_url(admin_url('admin-post.php')); ?>" style="margin-bottom:18px;">
                        <input type="hidden" name="action" value="deepglot_url_sync_control" />
                        <input type="hidden" name="sync_action" value="retry_failed" />
                        <?php wp_nonce_field('deepglot_url_sync_control'); ?>
                        <button type="submit" class="dg-btn-outline"><?php esc_html_e('Retry failed URLs', 'deepglot'); ?></button>
                    </form>
                <?php endif; ?>

                <?php if (is_array($preview)) : ?>
                    <div class="dg-alert info">
                        <strong><?php esc_html_e('URL preview', 'deepglot'); ?></strong>
                        <p>
                            <?php
                            printf(
                                /* translators: %d: number of target-language URLs in the preview. */
                                esc_html__('%d target pages will be synchronized.', 'deepglot'),
                                (int) ($preview['total'] ?? 0)
                            );
                            ?>
                        </p>
                        <ol>
                            <?php foreach ((array) ($preview['sample_urls'] ?? []) as $sampleUrl) : ?>
                                <li><code><?php echo esc_html((string) $sampleUrl); ?></code></li>
                            <?php endforeach; ?>
                        </ol>
                    </div>
                    <form method="post" action="<?php echo esc_url(admin_url('admin-post.php')); ?>">
                        <input type="hidden" name="action" value="deepglot_url_sync_start" />
                        <input type="hidden" name="preview_token" value="<?php echo esc_attr((string) ($preview['preview_token'] ?? '')); ?>" />
                        <input type="hidden" name="max_urls" value="<?php echo esc_attr((string) ($preview['max_urls'] ?? '')); ?>" />
                        <input type="hidden" name="source_offset" value="<?php echo esc_attr((string) ($preview['source_offset'] ?? '0')); ?>" />
                        <?php foreach ((array) ($preview['languages'] ?? []) as $language) : ?>
                            <input type="hidden" name="target_languages[]" value="<?php echo esc_attr((string) $language); ?>" />
                        <?php endforeach; ?>
                        <?php wp_nonce_field('deepglot_url_sync_start'); ?>
                        <button type="submit" class="dg-btn-primary"><?php esc_html_e('Confirm preview and start synchronization', 'deepglot'); ?></button>
                    </form>
                <?php else : ?>
                    <form method="post" action="<?php echo esc_url(admin_url('admin-post.php')); ?>">
                        <input type="hidden" name="action" value="deepglot_url_sync_preview" />
                        <input type="hidden" name="source_offset" value="<?php echo esc_attr((string) $nextSourceOffset); ?>" />
                        <?php wp_nonce_field('deepglot_url_sync_preview'); ?>
                        <div class="dg-field">
                            <label><?php esc_html_e('Target languages', 'deepglot'); ?></label>
                            <div class="dg-lang-row">
                                <?php foreach ($this->options->getTargetLanguages() as $language) : ?>
                                    <label>
                                        <input type="checkbox" name="target_languages[]" value="<?php echo esc_attr($language); ?>" checked />
                                        <?php echo esc_html(strtoupper($language)); ?>
                                    </label>
                                <?php endforeach; ?>
                            </div>
                        </div>
                        <div class="dg-field">
                            <label for="dg_sync_max_urls"><?php esc_html_e('Maximum number of target pages', 'deepglot'); ?></label>
                            <input id="dg_sync_max_urls" type="number" name="max_urls" min="1" max="<?php echo esc_attr((string) UrlTranslationSync::MAX_URLS); ?>" value="100" />
                            <p class="description"><?php esc_html_e('Start with a small sample on large sites. Each run requests at most two pages; synchronization waits when the translation queue is full.', 'deepglot'); ?></p>
                        </div>
                        <button type="submit" class="dg-btn-primary">
                            <?php echo esc_html($nextSourceOffset > 0
                                ? __('Load the next URL batch as a preview', 'deepglot')
                                : __('Create URL preview', 'deepglot')); ?>
                        </button>
                    </form>
                <?php endif; ?>
            <?php else : ?>
                <div class="dg-actions">
                    <a class="dg-btn-outline" href="<?php echo esc_url(admin_url('options-general.php?page=deepglot#deepglot-url-sync')); ?>"><?php esc_html_e('Update status', 'deepglot'); ?></a>
                    <form method="post" action="<?php echo esc_url(admin_url('admin-post.php')); ?>">
                        <input type="hidden" name="action" value="deepglot_url_sync_control" />
                        <input type="hidden" name="sync_action" value="<?php echo esc_attr($paused ? 'resume' : 'pause'); ?>" />
                        <?php wp_nonce_field('deepglot_url_sync_control'); ?>
                        <button type="submit" class="dg-btn-outline"><?php echo esc_html($paused ? __('Continue', 'deepglot') : __('Pause', 'deepglot')); ?></button>
                    </form>
                    <form method="post" action="<?php echo esc_url(admin_url('admin-post.php')); ?>">
                        <input type="hidden" name="action" value="deepglot_url_sync_control" />
                        <input type="hidden" name="sync_action" value="cancel" />
                        <?php wp_nonce_field('deepglot_url_sync_control'); ?>
                        <button
                            type="submit"
                            class="dg-btn-outline"
                            onclick="return window.confirm('<?php echo esc_js(__('Really cancel synchronization? Translations that have already been saved are retained.', 'deepglot')); ?>');"
                        ><?php esc_html_e('Cancel', 'deepglot'); ?></button>
                    </form>
                </div>
            <?php endif; ?>
        </section>
        <?php
    }

    /**
     * Render one editable multi-switcher card. The iframe is deliberately
     * same-origin and script-free; switcher-editor.js listens from the parent
     * document and persists only selectors accepted by Options.
     *
     * @param array<string,mixed> $instance
     * @param int|string $index
     */
    private function renderSwitcherInstanceEditor(array $instance, $index, string $optKey, string $previewUrl): void
    {
        $prefix = $optKey . '[switcher_instances][' . $index . ']';
        $idPrefix = 'dg-switcher-instance-' . preg_replace('/[^a-zA-Z0-9_-]/', '-', (string) $index);
        $configuredLanguages = array_values(array_unique(array_merge(
            [$this->options->getSourceLanguage()],
            $this->options->getTargetLanguages()
        )));
        ?>
        <section class="dg-switcher-instance" data-deepglot-instance-editor>
            <div class="dg-switcher-instance__header">
                <strong><?php echo esc_html((string) ($instance['name'] ?? __('Language switcher', 'deepglot'))); ?></strong>
                <button type="button" class="button-link-delete" data-deepglot-remove>
                    <?php esc_html_e('Remove instance', 'deepglot'); ?>
                </button>
            </div>

            <input type="hidden" name="<?php echo esc_attr($prefix . '[template]'); ?>" value="<?php echo esc_attr((string) ($instance['template'] ?? 'custom')); ?>" data-switcher-field="template" />
            <input type="hidden" name="<?php echo esc_attr($prefix . '[template_version]'); ?>" value="<?php echo esc_attr((string) ($instance['template_version'] ?? SwitcherTemplates::VERSION)); ?>" data-switcher-field="template_version" />

            <div class="dg-section-grid">
                <div class="dg-field">
                    <label for="<?php echo esc_attr($idPrefix . '-id'); ?>"><?php esc_html_e('Instance ID', 'deepglot'); ?></label>
                    <input id="<?php echo esc_attr($idPrefix . '-id'); ?>" type="text" name="<?php echo esc_attr($prefix . '[id]'); ?>" value="<?php echo esc_attr((string) ($instance['id'] ?? '')); ?>" maxlength="64" data-switcher-field="id" />
                </div>
                <div class="dg-field">
                    <label for="<?php echo esc_attr($idPrefix . '-name'); ?>"><?php esc_html_e('Name', 'deepglot'); ?></label>
                    <input id="<?php echo esc_attr($idPrefix . '-name'); ?>" type="text" name="<?php echo esc_attr($prefix . '[name]'); ?>" value="<?php echo esc_attr((string) ($instance['name'] ?? '')); ?>" data-switcher-field="name" />
                </div>
                <div class="dg-field">
                    <label for="<?php echo esc_attr($idPrefix . '-style'); ?>"><?php esc_html_e('Presentation', 'deepglot'); ?></label>
                    <select id="<?php echo esc_attr($idPrefix . '-style'); ?>" name="<?php echo esc_attr($prefix . '[style]'); ?>" data-switcher-field="style">
                        <option value="list" <?php selected(($instance['style'] ?? 'list'), 'list'); ?>><?php esc_html_e('Inline list', 'deepglot'); ?></option>
                        <option value="dropdown" <?php selected(($instance['style'] ?? 'list'), 'dropdown'); ?>><?php esc_html_e('Dropdown', 'deepglot'); ?></option>
                    </select>
                </div>
                <div class="dg-field">
                    <label for="<?php echo esc_attr($idPrefix . '-flag'); ?>"><?php esc_html_e('Flag style', 'deepglot'); ?></label>
                    <select id="<?php echo esc_attr($idPrefix . '-flag'); ?>" name="<?php echo esc_attr($prefix . '[flag_style]'); ?>" data-switcher-field="flag_style">
                        <?php foreach (Options::SWITCHER_FLAG_STYLES as $flagStyle) : ?>
                            <option value="<?php echo esc_attr($flagStyle); ?>" <?php selected(($instance['flag_style'] ?? 'rectangle_mat'), $flagStyle); ?>><?php echo esc_html($flagStyle); ?></option>
                        <?php endforeach; ?>
                    </select>
                </div>
                <div class="dg-field">
                    <label for="<?php echo esc_attr($idPrefix . '-label'); ?>"><?php esc_html_e('Language label', 'deepglot'); ?></label>
                    <select id="<?php echo esc_attr($idPrefix . '-label'); ?>" name="<?php echo esc_attr($prefix . '[label_format]'); ?>" data-switcher-field="label_format">
                        <option value="full_name" <?php selected(($instance['label_format'] ?? 'full_name'), 'full_name'); ?>><?php esc_html_e('Full language name', 'deepglot'); ?></option>
                        <option value="iso_code" <?php selected(($instance['label_format'] ?? 'full_name'), 'iso_code'); ?>><?php esc_html_e('ISO-Code', 'deepglot'); ?></option>
                    </select>
                </div>
                <div class="dg-field">
                    <label for="<?php echo esc_attr($idPrefix . '-position'); ?>"><?php esc_html_e('Position', 'deepglot'); ?></label>
                    <select id="<?php echo esc_attr($idPrefix . '-position'); ?>" name="<?php echo esc_attr($prefix . '[position]'); ?>" data-switcher-field="position">
                        <?php foreach (Options::SWITCHER_POSITIONS as $position) : ?>
                            <option value="<?php echo esc_attr($position); ?>" <?php selected(($instance['position'] ?? 'inline'), $position); ?>><?php echo esc_html($position); ?></option>
                        <?php endforeach; ?>
                    </select>
                </div>
                <div class="dg-field">
                    <label for="<?php echo esc_attr($idPrefix . '-responsive'); ?>"><?php esc_html_e('Hide on', 'deepglot'); ?></label>
                    <select id="<?php echo esc_attr($idPrefix . '-responsive'); ?>" name="<?php echo esc_attr($prefix . '[responsive_hide]'); ?>" data-switcher-field="responsive_hide">
                        <option value="none" <?php selected(($instance['responsive_hide'] ?? 'none'), 'none'); ?>><?php esc_html_e('No device', 'deepglot'); ?></option>
                        <option value="mobile" <?php selected(($instance['responsive_hide'] ?? 'none'), 'mobile'); ?>><?php esc_html_e('Mobile devices', 'deepglot'); ?></option>
                        <option value="desktop" <?php selected(($instance['responsive_hide'] ?? 'none'), 'desktop'); ?>><?php esc_html_e('Desktop devices', 'deepglot'); ?></option>
                    </select>
                </div>
                <div class="dg-field">
                    <label for="<?php echo esc_attr($idPrefix . '-breakpoint'); ?>"><?php esc_html_e('Breakpoint (px)', 'deepglot'); ?></label>
                    <input id="<?php echo esc_attr($idPrefix . '-breakpoint'); ?>" type="number" min="320" max="1920" name="<?php echo esc_attr($prefix . '[responsive_breakpoint]'); ?>" value="<?php echo esc_attr((string) ($instance['responsive_breakpoint'] ?? 768)); ?>" data-switcher-field="responsive_breakpoint" />
                </div>
            </div>

            <div class="dg-toggle-row" style="margin-top:14px;">
                <input id="<?php echo esc_attr($idPrefix . '-enabled'); ?>" type="checkbox" class="dg-toggle" name="<?php echo esc_attr($prefix . '[enabled]'); ?>" value="1" <?php checked(!empty($instance['enabled'])); ?> data-switcher-field="enabled" />
                <label for="<?php echo esc_attr($idPrefix . '-enabled'); ?>"><?php esc_html_e('Activate instance', 'deepglot'); ?></label>
                <input id="<?php echo esc_attr($idPrefix . '-auto'); ?>" type="checkbox" class="dg-toggle" name="<?php echo esc_attr($prefix . '[auto_inject]'); ?>" value="1" <?php checked(!empty($instance['auto_inject'])); ?> data-switcher-field="auto_inject" />
                <label for="<?php echo esc_attr($idPrefix . '-auto'); ?>"><?php esc_html_e('Place automatically', 'deepglot'); ?></label>
                <input id="<?php echo esc_attr($idPrefix . '-show-label'); ?>" type="checkbox" class="dg-toggle" name="<?php echo esc_attr($prefix . '[show_label]'); ?>" value="1" <?php checked(!empty($instance['show_label'])); ?> data-switcher-field="show_label" />
                <label for="<?php echo esc_attr($idPrefix . '-show-label'); ?>"><?php esc_html_e('Show label', 'deepglot'); ?></label>
            </div>

            <div class="dg-field" style="margin-top:14px;">
                <label for="<?php echo esc_attr($idPrefix . '-order'); ?>"><?php esc_html_e('Language order', 'deepglot'); ?></label>
                <input id="<?php echo esc_attr($idPrefix . '-order'); ?>" type="text" name="<?php echo esc_attr($prefix . '[language_order]'); ?>" value="<?php echo esc_attr(implode(', ', (array) ($instance['language_order'] ?? []))); ?>" placeholder="de, en, fr" data-switcher-field="language_order" />
            </div>

            <div class="dg-field">
                <label><?php esc_html_e('Custom flags', 'deepglot'); ?></label>
                <div class="dg-section-grid">
                    <?php foreach ($configuredLanguages as $language) : ?>
                        <?php /* translators: %s: target language code. */ ?>
                        <input type="text" name="<?php echo esc_attr($prefix . '[custom_flags][' . $language . ']'); ?>" value="<?php echo esc_attr((string) (($instance['custom_flags'][$language] ?? ''))); ?>" placeholder="<?php echo esc_attr(sprintf(__('%s: 🇦🇹 or https://…', 'deepglot'), strtoupper($language))); ?>" />
                    <?php endforeach; ?>
                </div>
            </div>

            <div class="dg-field">
                <label><?php esc_html_e('Language label', 'deepglot'); ?></label>
                <div class="dg-section-grid">
                    <?php foreach ($configuredLanguages as $language) : ?>
                        <label><?php echo esc_html(strtoupper($language)); ?>
                            <input type="text" name="<?php echo esc_attr($prefix . '[custom_names][' . $language . ']'); ?>" value="<?php echo esc_attr((string) (($instance['custom_names'][$language] ?? ''))); ?>" maxlength="80" />
                        </label>
                    <?php endforeach; ?>
                </div>
            </div>

            <div class="dg-field">
                <label for="<?php echo esc_attr($idPrefix . '-css'); ?>"><?php esc_html_e('Custom CSS', 'deepglot'); ?></label>
                <textarea id="<?php echo esc_attr($idPrefix . '-css'); ?>" name="<?php echo esc_attr($prefix . '[custom_css]'); ?>" data-switcher-field="custom_css"><?php echo esc_textarea((string) ($instance['custom_css'] ?? '')); ?></textarea>
            </div>

            <div class="dg-field">
                <label for="<?php echo esc_attr($idPrefix . '-selector'); ?>"><?php esc_html_e('DOM target for automatic placement', 'deepglot'); ?></label>
                <input id="<?php echo esc_attr($idPrefix . '-selector'); ?>" type="text" name="<?php echo esc_attr($prefix . '[selector]'); ?>" value="<?php echo esc_attr((string) ($instance['selector'] ?? '')); ?>" maxlength="<?php echo esc_attr((string) Options::SWITCHER_SELECTOR_MAX_LEN); ?>" placeholder="#site-header > nav.primary" data-deepglot-selector data-switcher-field="selector" />
                <button type="button" class="button" data-deepglot-pick aria-pressed="false" style="margin-top:8px;">
                    <?php esc_html_e('Select element in preview', 'deepglot'); ?>
                </button>
                <p class="description"><?php esc_html_e('If the target is missing or invalid, the Switcher will safely remain in the footer.', 'deepglot'); ?></p>
                <iframe
                    class="dg-switcher-preview"
                    src="<?php echo esc_url($previewUrl); ?>"
                    title="<?php esc_attr_e('Website preview for the Switcher placement', 'deepglot'); ?>"
                    sandbox="allow-same-origin"
                    loading="lazy"
                    data-deepglot-preview
                ></iframe>
            </div>
        </section>
        <?php
    }
}
