package com.clubcode.remote;

import org.junit.Test;

import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLHandshakeException;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.cert.Certificate;
import java.time.Instant;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Map;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

public final class ClubAuthTest {
    private static final ClubOrigin.PairingLink LINK =
            ClubOrigin.parsePairingLink("https://club.example:9443/pair?token=23456789ABCD");
    private static final String DESCRIPTOR = """
            "auth": {
              "policy": "remote-reachable",
              "sessionCookieName": "t3_session_4000",
              "bootstrapMethods": ["one-time-token"],
              "sessionMethods": ["browser-session-cookie"]
            }
            """;
    private static final String UNAUTHENTICATED = "{\"authenticated\":false," + DESCRIPTOR + "}";
    private static final String AUTHENTICATED = """
            {"authenticated":true,"role":"client","sessionMethod":"browser-session-cookie",
            """ + DESCRIPTOR + "}";
    private static final String COOKIE = "t3_session_https_9443=abc123.def456.ghi789.jkl000";
    private static final String BOOTSTRAP = """
            {"authenticated":true,"role":"client","sessionMethod":"browser-session-cookie","expiresAt":"%s"}
            """.formatted(Instant.now().plusSeconds(600));

    @Test
    public void exchangesPairingTokenOnlyInTheExactHttpsPostThenVerifiesClientCookie() throws Exception {
        FakeConnections transport = new FakeConnections(
                new Reply(200, UNAUTHENTICATED),
                new Reply(200, BOOTSTRAP, Map.of("Set-Cookie", List.of(COOKIE + "; Domain=.example; Path=/"))),
                new Reply(200, AUTHENTICATED));

        ClubAuth.IssuedCookie issued = transport.auth.pair(LINK);

        assertEquals("t3_session_https_9443", issued.name);
        assertTrue(issued.webViewHeader().startsWith(COOKIE + "; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age="));
        assertFalse(issued.webViewHeader().contains("Domain"));
        assertEquals(3, transport.requests.size());
        assertRequest(transport.requests.get(0), "/api/auth/session", "GET", null, "");
        assertRequest(transport.requests.get(1), "/api/auth/bootstrap", "POST", null, "{\"credential\":\"23456789ABCD\"}");
        assertRequest(transport.requests.get(2), "/api/auth/session", "GET", COOKIE, "");
    }

    @Test
    public void rejectsRedirectsBeforeAndAfterPairPost() {
        FakeConnections preflight = new FakeConnections(new Reply(307, ""));
        assertFailure(ClubAuth.Failure.INVALID_SERVER, () -> preflight.auth.pair(LINK));
        assertEquals(1, preflight.requests.size());
        assertFalse(preflight.requests.get(0).getInstanceFollowRedirects());
        assertEquals(0, preflight.requests.get(0).requestBody.size());

        FakeConnections post = new FakeConnections(new Reply(200, UNAUTHENTICATED), new Reply(307, ""));
        assertFailure(ClubAuth.Failure.INVALID_SERVER, () -> post.auth.pair(LINK));
        assertEquals(2, post.requests.size());
        assertFalse(post.requests.get(1).getInstanceFollowRedirects());
    }

    @Test
    public void rejectsUntrustedCertificatesBeforeSharingTheCredential() {
        ClubAuth auth = new ClubAuth(url -> {
            throw new SSLHandshakeException("test certificate mismatch");
        });

        assertFailure(ClubAuth.Failure.CERTIFICATE, () -> auth.pair(LINK));
    }

    @Test
    public void rejectsUnsupportedAuthDescriptorBeforePairing() {
        FakeConnections remote = new FakeConnections(new Reply(200, UNAUTHENTICATED.replace("remote-reachable", "unsafe-no-auth")));
        assertFailure(ClubAuth.Failure.INVALID_SERVER, () -> remote.auth.pair(LINK));
        assertEquals(1, remote.requests.size());
    }

    @Test
    public void refusesOwnerAndUnverifiedSessions() {
        FakeConnections owner = new FakeConnections(
                new Reply(200, UNAUTHENTICATED), new Reply(200, BOOTSTRAP.replace("client", "owner")));
        assertFailure(ClubAuth.Failure.REJECTED, () -> owner.auth.pair(LINK));

        FakeConnections unauthorized = new FakeConnections(
                new Reply(200, UNAUTHENTICATED),
                new Reply(200, BOOTSTRAP, Map.of("Set-Cookie", List.of(COOKIE))),
                new Reply(200, UNAUTHENTICATED));
        assertFailure(ClubAuth.Failure.EXPIRED, () -> unauthorized.auth.pair(LINK));
    }

    @Test
    public void refusesMissingAmbiguousAndInvalidCookies() {
        for (List<String> cookieHeaders : List.of(
                List.<String>of(), List.of("not_a_session=" + COOKIE),
                List.of(COOKIE, COOKIE.replace("https_9443", "4000")))) {
            FakeConnections transport = new FakeConnections(
                    new Reply(200, UNAUTHENTICATED),
                    new Reply(200, BOOTSTRAP, Map.of("Set-Cookie", cookieHeaders)));
            assertFailure(ClubAuth.Failure.INVALID_SERVER, () -> transport.auth.pair(LINK));
        }
    }

    @Test
    public void reconnectSelectsOnlyTheSavedCookieAndRefusesRevokedSessions() {
        assertEquals(COOKIE, ClubAuth.selectCookie("other=unused; " + COOKIE, "t3_session_https_9443"));
        assertNull(ClubAuth.selectCookie(COOKIE + "; " + COOKIE, "t3_session_https_9443"));
        assertNull(ClubAuth.selectCookie(COOKIE + "\r\nInjected: header", "t3_session_https_9443"));
        assertNull(ClubAuth.selectCookie(COOKIE, "t3_session_4000"));

        FakeConnections transport = new FakeConnections(new Reply(200, UNAUTHENTICATED));
        assertFailure(ClubAuth.Failure.EXPIRED, () -> transport.auth.verify(LINK.origin, COOKIE));
        assertRequest(transport.requests.get(0), "/api/auth/session", "GET", COOKIE, "");

        FakeConnections missing = new FakeConnections();
        assertFailure(ClubAuth.Failure.EXPIRED, () -> missing.auth.verify(LINK.origin, null));
        assertTrue(missing.requests.isEmpty());
    }

    @Test
    public void rejectsOversizedRepliesAndNeverIncludesServerDetailsInTheError() {
        FakeConnections oversized = new FakeConnections(new Reply(200, "X".repeat(8193)));
        assertFailure(ClubAuth.Failure.INVALID_SERVER, () -> oversized.auth.pair(LINK));

        FakeConnections rejected = new FakeConnections(new Reply(200, UNAUTHENTICATED), new Reply(401, "private diagnostics"));
        assertFailure(ClubAuth.Failure.REJECTED, () -> rejected.auth.pair(LINK));
    }

    private static void assertFailure(ClubAuth.Failure failure, org.junit.function.ThrowingRunnable operation) {
        ClubAuth.AuthException error = assertThrows(ClubAuth.AuthException.class, operation);
        assertEquals(failure, error.failure);
        assertEquals(failure.name(), error.getMessage());
        assertNull(error.getCause());
    }

    private static void assertRequest(FakeConnection request, String path, String method, String cookie, String body) {
        assertEquals(LINK.origin.value + path, request.getURL().toString());
        assertEquals(method, request.getRequestMethod());
        assertEquals(cookie, request.getRequestProperty("Cookie"));
        assertEquals(body, request.requestBody.toString(StandardCharsets.UTF_8));
        assertTrue(request.getReadTimeout() > 0);
        assertTrue(request.getConnectTimeout() > 0);
        assertFalse(request.getInstanceFollowRedirects());
        assertTrue(request.disconnected);
    }

    private record Reply(int status, String body, Map<String, List<String>> headers) {
        Reply(int status, String body) {
            this(status, body, Map.of());
        }
    }

    private static final class FakeConnections {
        final List<FakeConnection> requests = new ArrayList<>();
        final ClubAuth auth;

        FakeConnections(Reply... replies) {
            ArrayDeque<Reply> pending = new ArrayDeque<>(Arrays.asList(replies));
            auth = new ClubAuth(url -> {
                FakeConnection connection = new FakeConnection(url, pending.removeFirst());
                requests.add(connection);
                return connection;
            });
        }
    }

    private static final class FakeConnection extends HttpsURLConnection {
        private final Reply reply;
        final ByteArrayOutputStream requestBody = new ByteArrayOutputStream();
        boolean disconnected;

        FakeConnection(URL url, Reply reply) {
            super(url);
            this.reply = reply;
        }

        @Override public int getResponseCode() { return reply.status(); }
        @Override public String getContentType() { return "application/json; charset=UTF-8"; }
        @Override public Map<String, List<String>> getHeaderFields() { return reply.headers(); }
        @Override public InputStream getInputStream() {
            return new ByteArrayInputStream(reply.body().getBytes(StandardCharsets.UTF_8));
        }
        @Override public OutputStream getOutputStream() { return requestBody; }
        @Override public void disconnect() { disconnected = true; }
        @Override public boolean usingProxy() { return false; }
        @Override public void connect() {}
        @Override public String getCipherSuite() { throw new UnsupportedOperationException(); }
        @Override public Certificate[] getLocalCertificates() { throw new UnsupportedOperationException(); }
        @Override public Certificate[] getServerCertificates() { throw new UnsupportedOperationException(); }
    }
}
