package com.clubcode.remote;

import android.graphics.Bitmap;
import android.net.http.SslError;
import android.webkit.CookieManager;
import android.webkit.HttpAuthHandler;
import android.webkit.PermissionRequest;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.ServiceWorkerClient;
import android.webkit.ServiceWorkerController;
import android.webkit.SslErrorHandler;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import java.io.ByteArrayInputStream;
import java.util.Collections;

final class ClubWebView {
    static final String PILOT_PATH = "/settings/connections#remote-pilot";
    private static volatile ClubOrigin workerOrigin;

    interface Listener {
        void failed(WebView view, int message);
        void outsideLink();
    }

    static void configureServiceWorkers() {
        ServiceWorkerController controller = ServiceWorkerController.getInstance();
        controller.getServiceWorkerWebSettings().setAllowContentAccess(false);
        controller.getServiceWorkerWebSettings().setAllowFileAccess(false);
        controller.setServiceWorkerClient(new ServiceWorkerClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebResourceRequest request) {
                ClubOrigin origin = workerOrigin;
                return origin != null && origin.includes(request.getUrl().toString()) ? null : blocked();
            }
        });
    }

    static void setWorkerOrigin(ClubOrigin origin) {
        workerOrigin = origin;
    }

    static void configure(WebView view, ClubOrigin origin, Listener listener) {
        WebView.setWebContentsDebuggingEnabled(false);
        WebSettings settings = view.getSettings();
        // The Club web UI uses JavaScript and local settings. It has no access to Android APIs.
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setSupportMultipleWindows(false);
        settings.setJavaScriptCanOpenWindowsAutomatically(false);
        settings.setSafeBrowsingEnabled(true);
        CookieManager.getInstance().setAcceptThirdPartyCookies(view, false);
        view.setDownloadListener((url, agent, disposition, mimeType, length) -> listener.outsideLink());
        view.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onPermissionRequest(PermissionRequest request) {
                request.deny();
            }
        });
        view.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView web, WebResourceRequest request) {
                if (!origin.includes(request.getUrl().toString())) {
                    if (request.isForMainFrame()) {
                        listener.outsideLink();
                    }
                    return true;
                }
                return false;
            }

            @Override
            public WebResourceResponse shouldInterceptRequest(WebView web, WebResourceRequest request) {
                return origin.includes(request.getUrl().toString()) ? null : blocked();
            }

            @Override
            public void onPageStarted(WebView web, String url, Bitmap icon) {
                if (!origin.includes(url)) {
                    listener.failed(web, R.string.outside_link);
                }
            }

            @Override
            public void doUpdateVisitedHistory(WebView web, String url, boolean isReload) {
                if (origin.includes(url) && "/pair".equals(android.net.Uri.parse(url).getPath())) {
                    listener.failed(web, R.string.session_expired);
                }
            }

            @Override
            public void onReceivedSslError(WebView web, SslErrorHandler handler, SslError error) {
                handler.cancel();
                listener.failed(web, R.string.tls_error);
            }

            @Override
            public void onReceivedHttpAuthRequest(WebView web, HttpAuthHandler handler, String host, String realm) {
                handler.cancel();
            }

            @Override
            public void onReceivedError(WebView web, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame()) {
                    listener.failed(web, R.string.page_load_error);
                }
            }

            @Override
            public boolean onRenderProcessGone(WebView web, RenderProcessGoneDetail detail) {
                listener.failed(web, R.string.page_load_error);
                return true;
            }
        });
    }

    private static WebResourceResponse blocked() {
        return new WebResourceResponse("text/plain", "UTF-8", 403, "Blocked",
                Collections.emptyMap(), new ByteArrayInputStream(new byte[0]));
    }
}
