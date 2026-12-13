package com.clubcode.remote;

import org.junit.Test;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

public final class ClubOriginTest {
    private static final String TOKEN = "23456789ABCD";

    @Test
    public void acceptsClubQueryAndFragmentLinks() {
        ClubOrigin.PairingLink query = ClubOrigin.parsePairingLink("https://CLUB.example:443/pair?token=" + TOKEN);
        ClubOrigin.PairingLink fragment = ClubOrigin.parsePairingLink(" https://club.example:9443/pair#token=" + TOKEN + " ");

        assertEquals("https://club.example", query.origin.value);
        assertEquals("https://club.example:9443", fragment.origin.value);
        assertEquals(TOKEN, query.credential);
        assertEquals(TOKEN, fragment.credential);
    }

    @Test
    public void matchesTheFullHttpsOrigin() {
        ClubOrigin origin = ClubOrigin.parseSavedOrigin("https://club.example:9443");

        assertTrue(origin.includes("https://CLUB.example:9443/settings/connections#remote-pilot"));
        for (String outside : new String[]{
                "http://club.example:9443/", "https://club.example/", "https://club.example:9444/",
                "https://club.example.attacker.test:9443/", "https://user@club.example:9443/",
                "https://club.example.:9443/", "content://club.example:9443/path", "file:///android_asset/index.html",
                "https://club.example:09443/", "https://club.example:9443\\@outside.test/", "about:blank"
        }) {
            assertFalse(outside, origin.includes(outside));
        }
    }

    @Test
    public void acceptsCanonicalIpAddresses() {
        ClubOrigin ipv4 = ClubOrigin.parsePairingLink("https://192.0.2.1/pair#token=" + TOKEN).origin;
        ClubOrigin ipv6 = ClubOrigin.parsePairingLink("https://[2001:db8::1]:9443/pair#token=" + TOKEN).origin;

        assertEquals("https://192.0.2.1", ipv4.value);
        assertTrue(ipv6.includes("https://[2001:0DB8:0:0:0:0:0:1]:9443/api/auth/session"));
        assertFalse(ipv6.includes("https://[2001:db8::2]:9443/api/auth/session"));
        assertEquals(ipv6.value, ClubOrigin.parseSavedOrigin(ipv6.value).value);
    }

    @Test
    public void rejectsAmbiguousLinksAndTokenLocations() {
        for (String invalid : new String[]{
                "http://club.example/pair#token=" + TOKEN, "https://user:pass@club.example/pair#token=" + TOKEN,
                "https://club.example/pair?token=" + TOKEN + "#token=" + TOKEN,
                "https://club.example/pair?token=" + TOKEN + "&token=" + TOKEN,
                "https://club.example/pair?redirect=elsewhere&token=" + TOKEN,
                "https://club.example/pair?token=%32" + TOKEN.substring(1),
                "https://club.example/%70air?token=" + TOKEN,
                "https://club.example/login?token=" + TOKEN, "https://club.example/pair",
                "https://club.example:0/pair?token=" + TOKEN, "https://club.example:65536/pair?token=" + TOKEN,
                "https://club.example:/pair#token=" + TOKEN, "https://0177.0.0.1/pair#token=" + TOKEN,
                "https://2130706433/pair#token=" + TOKEN, "https://[fe80::1%25wlan0]/pair#token=" + TOKEN,
                "https://[::ffff:192.0.2.1]/pair#token=" + TOKEN
        }) {
            assertThrows(IllegalArgumentException.class, () -> ClubOrigin.parsePairingLink(invalid));
        }
    }

    @Test
    public void savedRecordCanOnlyContainTheCanonicalOrigin() {
        for (String invalid : new String[]{
                "https://club.example/", "https://club.example/pair?token=" + TOKEN, "https://club.example:443",
                "https://club.example#token=" + TOKEN, "http://club.example", "https://CLUB.example"
        }) {
            assertThrows(IllegalArgumentException.class, () -> ClubOrigin.parseSavedOrigin(invalid));
        }
    }
}
