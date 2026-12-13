package com.clubcode.remote;

import java.net.Inet6Address;
import java.net.InetAddress;
import java.net.URI;
import java.net.URISyntaxException;
import java.net.UnknownHostException;
import java.util.Locale;
import java.util.regex.Pattern;

final class ClubOrigin {
    private static final int MAX_URL_LENGTH = 4096;
    private static final Pattern TOKEN = Pattern.compile("[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{12}");
    private static final Pattern IPV4_PART = Pattern.compile("0|[1-9][0-9]{0,2}");
    private static final Pattern DNS_LAST_LABEL = Pattern.compile("[a-z][a-z0-9-]*");

    final String value;

    private ClubOrigin(String value) {
        this.value = value;
    }

    static PairingLink parsePairingLink(String input) {
        URI uri = parseUri(input.trim());
        ClubOrigin origin = fromUri(uri);
        if (!"/pair".equals(uri.getRawPath())) {
            throw invalid();
        }
        String query = uri.getRawQuery();
        String fragment = uri.getRawFragment();
        if ((query == null) == (fragment == null)) {
            throw invalid();
        }
        String parameter = query == null ? fragment : query;
        if (!parameter.startsWith("token=") || !TOKEN.matcher(parameter.substring(6)).matches()) {
            throw invalid();
        }
        return new PairingLink(origin, parameter.substring(6));
    }

    static ClubOrigin parseSavedOrigin(String input) {
        ClubOrigin origin = fromUri(parseUri(input));
        if (!origin.value.equals(input)) {
            throw invalid();
        }
        return origin;
    }

    boolean includes(String input) {
        try {
            return value.equals(fromUri(parseUri(input)).value);
        } catch (IllegalArgumentException exception) {
            return false;
        }
    }

    private static URI parseUri(String input) {
        if (input == null || input.length() > MAX_URL_LENGTH) {
            throw invalid();
        }
        try {
            return new URI(input);
        } catch (URISyntaxException exception) {
            throw invalid();
        }
    }

    private static ClubOrigin fromUri(URI uri) {
        String host = uri.getHost();
        int port = uri.getPort();
        if (!"https".equalsIgnoreCase(uri.getScheme()) || host == null || uri.getRawUserInfo() != null
                || port == 0 || port > 65535) {
            throw invalid();
        }
        String authority = host + (port == -1 ? "" : ":" + port);
        if (!authority.equalsIgnoreCase(uri.getRawAuthority())) {
            throw invalid();
        }

        host = host.toLowerCase(Locale.ROOT);
        if (host.startsWith("[")) {
            host = canonicalIpv6(host);
        } else {
            validateDnsOrIpv4(host);
        }
        return new ClubOrigin("https://" + host + (port == -1 || port == 443 ? "" : ":" + port));
    }

    private static String canonicalIpv6(String host) {
        if (host.contains("%")) {
            throw invalid();
        }
        try {
            // The brackets and URI host parser make this a numeric address, with no DNS lookup.
            InetAddress address = InetAddress.getByName(host);
            if (address instanceof Inet6Address) {
                return "[" + address.getHostAddress() + "]";
            }
        } catch (UnknownHostException exception) {
            throw invalid();
        }
        throw invalid();
    }

    private static void validateDnsOrIpv4(String host) {
        String[] labels = host.split("\\.", -1);
        String last = labels[labels.length - 1];
        if (DNS_LAST_LABEL.matcher(last).matches()) {
            return;
        }

        // Reject shorthand, octal and other numeric host forms with different browser parsing.
        if (labels.length != 4) {
            throw invalid();
        }
        for (String label : labels) {
            if (!IPV4_PART.matcher(label).matches() || Integer.parseInt(label) > 255) {
                throw invalid();
            }
        }
    }

    private static IllegalArgumentException invalid() {
        return new IllegalArgumentException("Invalid Club Code URL");
    }

    static final class PairingLink {
        final ClubOrigin origin;
        final String credential;

        private PairingLink(ClubOrigin origin, String credential) {
            this.origin = origin;
            this.credential = credential;
        }
    }
}
