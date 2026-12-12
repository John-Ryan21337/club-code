package com.clubcode.remote;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Context;
import android.content.SharedPreferences;
import android.os.Build;
import android.os.Bundle;
import android.text.InputFilter;
import android.text.InputType;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.WebStorage;
import android.webkit.WebView;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;
import android.window.OnBackInvokedDispatcher;

import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class MainActivity extends Activity {
    private final ExecutorService network = Executors.newSingleThreadExecutor();
    private final ClubAuth auth = new ClubAuth();
    private final SessionOperation operation = new SessionOperation();

    private SharedPreferences preferences;
    private CookieManager cookies;
    private ClubOrigin savedOrigin;
    private String cookieName;
    private WebView web;
    private EditText linkField;
    private boolean webAvailable;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        if (Build.VERSION.SDK_INT >= 33) {
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                    OnBackInvokedDispatcher.PRIORITY_DEFAULT, this::back);
        }
        preferences = getSharedPreferences("club_remote", Context.MODE_PRIVATE);
        try {
            cookies = CookieManager.getInstance();
            ClubWebView.configureServiceWorkers();
            webAvailable = true;
        } catch (RuntimeException exception) {
            showHome(R.string.webview_error);
            return;
        }
        if (readSavedSession()) {
            showHome(0);
        } else {
            forgetLocal(0);
        }
    }

    private boolean readSavedSession() {
        try {
            String origin = preferences.getString("origin", null);
            String name = preferences.getString("cookie_name", null);
            if (origin != null && ClubAuth.isCookieName(name)) {
                savedOrigin = ClubOrigin.parseSavedOrigin(origin);
                cookieName = name;
                return true;
            }
        } catch (IllegalArgumentException | ClassCastException exception) {
            // Clear an invalid saved record before accepting another pairing link.
        }
        return false;
    }

    private void showHome(int messageId) {
        LinearLayout frame = new LinearLayout(this);
        frame.setOrientation(LinearLayout.VERTICAL);
        frame.setPadding(dp(24), dp(24), dp(24), dp(24));
        ScrollView scroll = new ScrollView(this);
        scroll.addView(frame);
        setScreen(scroll);

        TextView heading = text(getString(R.string.app_name), 28);
        heading.setAccessibilityHeading(true);
        frame.addView(heading);
        if (messageId != 0) {
            TextView status = text(getString(messageId), 16);
            status.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
            frame.addView(status);
        }

        linkField = null;
        if (!webAvailable || operation.isPending()) {
            return;
        }
        if (savedOrigin != null) {
            TextView address = text(savedOrigin.value, 16);
            address.setTextDirection(View.TEXT_DIRECTION_LTR);
            frame.addView(address);
            frame.addView(button(R.string.reconnect, this::reconnect));
            frame.addView(button(R.string.forget, this::confirmForget));
            return;
        }

        frame.addView(text(getString(R.string.pair_help), 16));
        linkField = new EditText(this);
        linkField.setHint(R.string.pairing_link);
        linkField.setContentDescription(getString(R.string.pairing_link));
        linkField.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
        linkField.setSingleLine(true);
        linkField.setSaveEnabled(false);
        linkField.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO);
        linkField.setTextDirection(View.TEXT_DIRECTION_LTR);
        linkField.setFilters(new InputFilter[]{new InputFilter.LengthFilter(4096)});
        frame.addView(linkField);
        frame.addView(button(R.string.pair, this::confirmPair));
    }

    private void confirmPair() {
        ClubOrigin.PairingLink link;
        try {
            link = ClubOrigin.parsePairingLink(linkField.getText().toString());
        } catch (IllegalArgumentException exception) {
            linkField.setError(getString(R.string.invalid_link));
            return;
        }
        linkField.getText().clear();
        new AlertDialog.Builder(this)
                .setMessage(getString(R.string.confirm_pair, link.origin.value))
                .setNegativeButton(R.string.cancel, null)
                .setPositiveButton(R.string.pair, (dialog, which) -> pair(link))
                .show();
    }

    private void pair(ClubOrigin.PairingLink link) {
        int token = operation.begin();
        showHome(R.string.pairing);
        network.execute(() -> {
            try {
                ClubAuth.IssuedCookie issued = auth.pair(link);
                runOnUiThread(() -> storePairedSession(token, link.origin, issued));
            } catch (ClubAuth.AuthException error) {
                runOnUiThread(() -> showAuthError(token, error));
            }
        });
    }

    private void storePairedSession(int token, ClubOrigin origin, ClubAuth.IssuedCookie issued) {
        if (!operation.accepts(token)) {
            return;
        }
        // The cookie belongs to this app's WebView profile. Persist the origin only after it exists.
        cookies.setCookie(origin.value, issued.webViewHeader(), accepted -> {
            if (!operation.accepts(token)) {
                return;
            }
            operation.finish(token);
            if (!Boolean.TRUE.equals(accepted) || !savePairing(origin, issued.name)) {
                forgetLocal(R.string.local_storage_error);
                return;
            }
            openClub();
        });
    }

    private boolean savePairing(ClubOrigin origin, String name) {
        cookies.flush();
        if (!preferences.edit().putString("origin", origin.value).putString("cookie_name", name).commit()) {
            return false;
        }
        savedOrigin = origin;
        cookieName = name;
        return true;
    }

    private void reconnect() {
        ClubOrigin origin = savedOrigin;
        String cookie = ClubAuth.selectCookie(cookies.getCookie(origin.value + ClubAuth.SESSION_PATH), cookieName);
        int token = operation.begin();
        showHome(R.string.checking_session);
        network.execute(() -> {
            try {
                auth.verify(origin, cookie);
                runOnUiThread(() -> {
                    if (operation.accepts(token)) {
                        operation.finish(token);
                        openClub();
                    }
                });
            } catch (ClubAuth.AuthException error) {
                runOnUiThread(() -> showAuthError(token, error));
            }
        });
    }

    private void showAuthError(int token, ClubAuth.AuthException error) {
        if (!operation.accepts(token)) {
            return;
        }
        operation.finish(token);
        if (error.failure == ClubAuth.Failure.EXPIRED && savedOrigin != null) {
            forgetLocal(R.string.session_expired);
            return;
        }
        int message = switch (error.failure) {
            case REJECTED -> R.string.auth_rejected;
            case EXPIRED -> R.string.session_expired;
            case INVALID_SERVER -> R.string.invalid_server;
            case CERTIFICATE -> R.string.tls_error;
            case NETWORK -> R.string.network_error;
        };
        showHome(message);
    }

    private void confirmForget() {
        new AlertDialog.Builder(this)
                .setTitle(R.string.forget)
                .setMessage(R.string.forget_warning)
                .setNegativeButton(R.string.cancel, null)
                .setPositiveButton(R.string.forget, (dialog, which) -> forgetLocal(R.string.local_forgotten))
                .show();
    }

    private void forgetLocal(int message) {
        int token = operation.begin();
        closeWeb();
        ClubOrigin forgotten = savedOrigin;
        String forgottenCookieName = cookieName;
        boolean removed = (!preferences.contains("origin") && !preferences.contains("cookie_name"))
                || preferences.edit().clear().commit();
        savedOrigin = null;
        cookieName = null;
        cookies.removeAllCookies(hadCookies -> {
            if (!operation.accepts(token)) {
                return;
            }
            cookies.flush();
            if (forgotten != null && ClubAuth.selectCookie(
                    cookies.getCookie(forgotten.value + ClubAuth.SESSION_PATH), forgottenCookieName) != null) {
                operation.finish(token);
                webAvailable = false;
                showHome(R.string.local_storage_error);
                return;
            }
            try {
                WebStorage.getInstance().deleteAllData();
                WebView cleanup = new WebView(this);
                cleanup.clearCache(true);
                cleanup.destroy();
            } catch (RuntimeException exception) {
                operation.finish(token);
                webAvailable = false;
                showHome(R.string.webview_error);
                return;
            }
            operation.finish(token);
            showHome(removed ? message : R.string.local_storage_error);
        });
        showHome(0);
    }

    private void openClub() {
        WebView view;
        ClubOrigin origin = savedOrigin;
        try {
            view = new WebView(this);
        } catch (RuntimeException exception) {
            showHome(R.string.webview_error);
            return;
        }
        web = view;
        ClubWebView.configure(view, origin, new ClubWebView.Listener() {
            @Override
            public void failed(WebView failedView, int message) {
                if (web == failedView) {
                    closeWeb();
                    if (message == R.string.session_expired) {
                        forgetLocal(message);
                    } else {
                        showHome(message);
                    }
                }
            }

            @Override
            public void outsideLink() {
                Toast.makeText(MainActivity.this, R.string.outside_link, Toast.LENGTH_SHORT).show();
            }
        });

        LinearLayout frame = new LinearLayout(this);
        frame.setOrientation(LinearLayout.VERTICAL);
        LinearLayout buttons = new LinearLayout(this);
        buttons.addView(button(R.string.disconnect, this::disconnect),
                new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
        buttons.addView(button(R.string.remote_pilot, () -> {
            if (web == view) {
                view.loadUrl(origin.value + ClubWebView.PILOT_PATH);
            }
        }), new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
        frame.addView(buttons);
        frame.addView(view, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1));
        setScreen(frame);
        ClubWebView.setWorkerOrigin(origin);
        view.loadUrl(origin.value + "/");
    }

    private void disconnect() {
        closeWeb();
        showHome(R.string.local_disconnected);
    }

    private void closeWeb() {
        WebView closing = web;
        web = null;
        ClubWebView.setWorkerOrigin(null);
        if (closing != null) {
            if (closing.getParent() instanceof ViewGroup parent) {
                parent.removeView(closing);
            }
            closing.destroy();
        }
    }

    private void back() {
        if (web == null) {
            finish();
        } else if (web.canGoBack()) {
            web.goBack();
        } else {
            disconnect();
        }
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        back();
    }

    @Override
    protected void onDestroy() {
        operation.close();
        network.shutdownNow();
        closeWeb();
        super.onDestroy();
    }

    private TextView text(String value, int size) {
        TextView view = new TextView(this);
        view.setText(value);
        view.setTextSize(size);
        view.setPadding(0, dp(8), 0, dp(8));
        return view;
    }

    private Button button(int label, Runnable action) {
        Button button = new Button(this);
        button.setText(label);
        button.setMinHeight(dp(48));
        button.setOnClickListener(view -> action.run());
        return button;
    }

    private int dp(int densityIndependent) {
        return Math.round(densityIndependent * getResources().getDisplayMetrics().density);
    }

    @SuppressWarnings("deprecation")
    private void setScreen(View screen) {
        screen.setOnApplyWindowInsetsListener((view, insets) -> {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                android.graphics.Insets padding = insets.getInsets(
                        WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
                view.setPadding(padding.left, padding.top, padding.right, padding.bottom);
                return WindowInsets.CONSUMED;
            }
            view.setPadding(insets.getSystemWindowInsetLeft(), insets.getSystemWindowInsetTop(),
                    insets.getSystemWindowInsetRight(), insets.getSystemWindowInsetBottom());
            return insets.consumeSystemWindowInsets();
        });
        setContentView(screen);
        screen.requestApplyInsets();
    }
}
