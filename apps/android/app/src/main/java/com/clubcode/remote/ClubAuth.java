package com.clubcode.remote;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLException;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.time.DateTimeException;
import java.time.Instant;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.regex.Pattern;

final class ClubAuth {
    static final String SESSION_PATH = "/api/auth/session";
    private static final String BOOTSTRAP_PATH = "/api/auth/bootstrap";
    private static final String COOKIE_SESSION = "browser-session-cookie";
    private static final int TIMEOUT_MS = 8000;
    private static final int MAX_BODY_BYTES = 8192;
    private static final Pattern COOKIE_NAME = Pattern.compile("t3_session(?:_(?:https_)?[0-9]{1,5})?");
    private static final Pattern COOKIE_VALUE = Pattern.compile("[A-Za-z0-9_.-]{20,3500}");

    private final ConnectionFactory connections;

    ClubAuth() {
        this(url -> (HttpsURLConnection) url.openConnection());
    }

    ClubAuth(ConnectionFactory connections) {
        this.connections = connections;
    }

    interface ConnectionFactory {
        HttpsURLConnection open(URL url) throws IOException;
    }

    enum Failure {
        REJECTED, EXPIRED, INVALID_SERVER, CERTIFICATE, NETWORK
    }

    static final class AuthException extends Exception {
        final Failure failure;

        AuthException(Failure failure) {
            super(failure.name());
            this.failure = failure;
        }
    }

    static final class IssuedCookie {
        final String name;
        private final String pair;
        private final long maxAge;

        private IssuedCookie(String name, String pair, long maxAge) {
            this.name = name;
            this.pair = pair;
            this.maxAge = maxAge;
        }

        String webViewHeader() {
            return pair + "; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=" + maxAge;
        }
    }

    IssuedCookie pair(ClubOrigin.PairingLink link) throws AuthException {
        Response before = request(link.origin, SESSION_PATH, null, null);
        validateDescriptor(before, true);

        byte[] body;
        try {
            body = new JSONObject().put("credential", link.credential).toString()
                    .getBytes(StandardCharsets.UTF_8);
        } catch (JSONException exception) {
            throw new AuthException(Failure.INVALID_SERVER);
        }
        Response response = request(link.origin, BOOTSTRAP_PATH, null, body);
        if (response.code == 400 || response.code == 401 || response.code == 403 || response.code == 410) {
            throw new AuthException(Failure.REJECTED);
        }

        JSONObject json = requireSuccess(response);
        if (!isClientCookieSession(json)) {
            throw new AuthException(Failure.REJECTED);
        }

        long age;
        try {
            age = Instant.parse(json.optString("expiresAt")).getEpochSecond() - Instant.now().getEpochSecond();
        } catch (DateTimeException exception) {
            throw new AuthException(Failure.INVALID_SERVER);
        }
        if (age <= 0) {
            throw new AuthException(Failure.INVALID_SERVER);
        }
        IssuedCookie cookie = readIssuedCookie(response.cookies, age);
        verify(link.origin, cookie.pair);
        return cookie;
    }

    void verify(ClubOrigin origin, String cookie) throws AuthException {
        if (!isSessionCookie(cookie)) {
            throw new AuthException(Failure.EXPIRED);
        }
        Response response = request(origin, SESSION_PATH, cookie, null);
        if (response.code == 401 || response.code == 403) {
            throw new AuthException(Failure.EXPIRED);
        }
        JSONObject json = validateDescriptor(response, false);
        if (!isClientCookieSession(json)) {
            throw new AuthException(Failure.EXPIRED);
        }
    }

    static boolean isCookieName(String name) {
        return name != null && COOKIE_NAME.matcher(name).matches();
    }

    static String selectCookie(String header, String expectedName) {
        if (header == null || !isCookieName(expectedName)) {
            return null;
        }
        String cookie = null;
        for (String entry : header.split(";")) {
            String pair = entry.trim();
            if (pair.startsWith(expectedName + "=")) {
                if (cookie != null || !isSessionCookie(pair)) {
                    return null;
                }
                cookie = pair;
            }
        }
        return cookie;
    }

    private static boolean isSessionCookie(String pair) {
        if (pair == null) {
            return false;
        }
        int equals = pair.indexOf('=');
        return equals > 0 && isCookieName(pair.substring(0, equals))
                && COOKIE_VALUE.matcher(pair.substring(equals + 1)).matches();
    }

    private static IssuedCookie readIssuedCookie(List<String> cookies, long age) throws AuthException {
        IssuedCookie issued = null;
        for (String header : cookies) {
            String pair = header.split(";", 2)[0].trim();
            if (!isSessionCookie(pair)) {
                continue;
            }
            if (issued != null) {
                throw new AuthException(Failure.INVALID_SERVER);
            }
            issued = new IssuedCookie(pair.substring(0, pair.indexOf('=')), pair, age);
        }
        if (issued == null) {
            throw new AuthException(Failure.INVALID_SERVER);
        }
        return issued;
    }

    private static boolean isClientCookieSession(JSONObject json) {
        return Boolean.TRUE.equals(json.opt("authenticated"))
                && "client".equals(json.opt("role"))
                && COOKIE_SESSION.equals(json.opt("sessionMethod"));
    }

    private static JSONObject validateDescriptor(Response response, boolean requirePairing) throws AuthException {
        JSONObject json = requireSuccess(response);
        JSONObject auth = json.optJSONObject("auth");
        if (!(json.opt("authenticated") instanceof Boolean) || auth == null
                || !"remote-reachable".equals(auth.opt("policy"))
                || !isCookieName(auth.optString("sessionCookieName"))
                || !contains(auth.optJSONArray("sessionMethods"), COOKIE_SESSION)
                || (requirePairing && !contains(auth.optJSONArray("bootstrapMethods"), "one-time-token"))) {
            throw new AuthException(Failure.INVALID_SERVER);
        }
        return json;
    }

    private static boolean contains(JSONArray array, String expected) {
        if (array != null) {
            for (int index = 0; index < array.length(); index++) {
                if (expected.equals(array.opt(index))) {
                    return true;
                }
            }
        }
        return false;
    }

    private static JSONObject requireSuccess(Response response) throws AuthException {
        if (response.code != 200 || response.json == null) {
            throw new AuthException(Failure.INVALID_SERVER);
        }
        return response.json;
    }

    private Response request(ClubOrigin origin, String path, String cookie, byte[] body) throws AuthException {
        HttpsURLConnection connection = null;
        try {
            connection = connections.open(new URL(origin.value + path));
            connection.setConnectTimeout(TIMEOUT_MS);
            connection.setReadTimeout(TIMEOUT_MS);
            connection.setInstanceFollowRedirects(false);
            connection.setUseCaches(false);
            connection.setRequestProperty("Accept", "application/json");
            connection.setRequestProperty("Cache-Control", "no-store");
            connection.setRequestProperty("User-Agent", "ClubCodeRemote/0.1 (Android; Mobile)");
            if (cookie != null) {
                connection.setRequestProperty("Cookie", cookie);
            }
            if (body != null) {
                connection.setRequestMethod("POST");
                connection.setDoOutput(true);
                connection.setRequestProperty("Content-Type", "application/json");
                connection.setFixedLengthStreamingMode(body.length);
                try (OutputStream output = connection.getOutputStream()) {
                    output.write(body);
                }
            }
            int status = connection.getResponseCode();
            if (status != 200) {
                return new Response(status, null, Collections.emptyList());
            }
            String contentType = connection.getContentType();
            if (contentType == null || !"application/json".equalsIgnoreCase(contentType.split(";", 2)[0].trim())) {
                throw new AuthException(Failure.INVALID_SERVER);
            }
            List<String> cookies = Collections.emptyList();
            if (body != null) {
                for (Map.Entry<String, List<String>> header : connection.getHeaderFields().entrySet()) {
                    if ("Set-Cookie".equalsIgnoreCase(header.getKey())) {
                        cookies = header.getValue();
                        break;
                    }
                }
            }
            try (InputStream input = connection.getInputStream()) {
                return new Response(status, readJson(input), cookies);
            }
        } catch (SSLException exception) {
            throw new AuthException(Failure.CERTIFICATE);
        } catch (IOException exception) {
            throw new AuthException(Failure.NETWORK);
        } catch (JSONException exception) {
            throw new AuthException(Failure.INVALID_SERVER);
        } finally {
            if (connection != null) {
                connection.disconnect();
            }
        }
    }

    private static JSONObject readJson(InputStream input) throws IOException, JSONException, AuthException {
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        byte[] buffer = new byte[1024];
        long deadline = System.nanoTime() + TIMEOUT_MS * 1_000_000L;
        for (int count; (count = input.read(buffer)) != -1;) {
            if (bytes.size() + count > MAX_BODY_BYTES) {
                throw new AuthException(Failure.INVALID_SERVER);
            }
            if (System.nanoTime() - deadline >= 0) {
                throw new AuthException(Failure.NETWORK);
            }
            bytes.write(buffer, 0, count);
        }
        return new JSONObject(new String(bytes.toByteArray(), StandardCharsets.UTF_8));
    }

    private static final class Response {
        final int code;
        final JSONObject json;
        final List<String> cookies;

        Response(int code, JSONObject json, List<String> cookies) {
            this.code = code;
            this.json = json;
            this.cookies = cookies;
        }
    }
}
