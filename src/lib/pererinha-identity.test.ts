import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import React from "react";
import { renderToString } from "react-dom/server";

import { PERERINHA_USER_ID, isPererinhaUser } from "./identity/pererinha";
import {
  PererinhaIdentity,
  UserIdentityName,
} from "../components/ui/PererinhaIdentity";
import { ProfileIdentityHeader } from "../components/profile/ProfileIdentityHeader";

describe("Pererinha Global Visual Identity", () => {
  it("identifies Pererinha exclusively by permanent userId (pererinha_id)", () => {
    assert.equal(PERERINHA_USER_ID, "pererinha_id");
    assert.equal(isPererinhaUser("pererinha_id"), true);
    assert.equal(isPererinhaUser(" pererinha_id "), true);

    assert.equal(isPererinhaUser("pererinha"), false);
    assert.equal(isPererinhaUser("Pererinha"), false);
    assert.equal(isPererinhaUser("pererinhapoo@gmail.com"), false);
    assert.equal(isPererinhaUser("user_123"), false);
    assert.equal(isPererinhaUser(""), false);
    assert.equal(isPererinhaUser(null), false);
    assert.equal(isPererinhaUser(undefined), false);
  });

  it("renders metallic violet/silver/amethyst wordmark and stationary crown across all sizes without sweep-bar or gold tones", () => {
    const sizes = ["xs", "sm", "md", "lg"] as const;
    for (const size of sizes) {
      const html = renderToString(
        React.createElement(PererinhaIdentity, { size }),
      );
      assert.match(html, /data-pererinha-identity="true"/);
      assert.match(html, new RegExp(`data-size="${size}"`));
      assert.match(html, /pererinha-name-base/);
      assert.match(html, /Pererinha/);
      assert.match(html, /width="190"/);
      assert.match(html, /height="38"/);
      assert.match(html, /pererinha-metallic-luster/);
      assert.match(html, /pererinha-edge-rim-luster/);
      assert.match(html, /pererinha-crystal-glint-a/);
      assert.match(html, /pererinha-crystal-glint-b/);
      assert.match(html, /data-pererinha-crown="stationary"/);
      // Must NOT use generic sweep-bar crossing letters
      assert.doesNotMatch(html, /pererinha-svg-sheen/);
      // Metallic violet, silver rim, amethyst highlights
      assert.match(html, /#7e22ce/i);
      assert.match(html, /#cbd5e1/i);
      assert.match(html, /#c084fc/i);
      // No legacy gold tones
      assert.doesNotMatch(html, /#D9A441|#FFE8A3|#91621E/i);
      // No bouncing/spinning/pulsing crown animations
      assert.doesNotMatch(html, /animate-bounce|animate-spin|animate-pulse/);
    }
  });

  it("assigns unique SVG IDs per rendered instance for SSR hydration safety", () => {
    const html = renderToString(
      React.createElement(
        "div",
        null,
        React.createElement(PererinhaIdentity, { size: "sm" }),
        React.createElement(PererinhaIdentity, { size: "xs", inline: true }),
      ),
    );
    const maskMatches = html.match(/id="pererinhaMask-[^"]+"/g) ?? [];
    assert.equal(maskMatches.length, 2);
    assert.notEqual(maskMatches[0], maskMatches[1]);
  });

  it("renders UserIdentityName strictly by userId and ignores impersonating display names", () => {
    const officialHtml = renderToString(
      React.createElement(UserIdentityName, {
        userId: "pererinha_id",
        fallbackName: "Matheus Pererinha",
        size: "sm",
      }),
    );
    assert.match(officialHtml, /data-pererinha-identity="true"/);

    const imposterHtml = renderToString(
      React.createElement(UserIdentityName, {
        userId: "user_other_99",
        fallbackName: "Pererinha",
        size: "sm",
      }),
    );
    assert.doesNotMatch(imposterHtml, /data-pererinha-identity="true"/);
    assert.match(imposterHtml, />Pererinha</);
  });

  it("keeps Pererinha visual identity strictly separate from admin/role badges in ProfileIdentityHeader", () => {
    // Imposter named "Pererinha" with email/nick/badgeAdmin must NOT get Pererinha visual identity
    const imposterHeaderHtml = renderToString(
      React.createElement(ProfileIdentityHeader, {
        name: "Pererinha",
        nick: "Pererinha",
        bio: "Outro usuário",
        image: null,
        isOwner: false,
        followersCount: 0,
        followingCount: 0,
        favorites: [],
        onOpenFollowers: () => {},
        onOpenFollowing: () => {},
        userId: "imposter_id",
        email: "pererinhapoo@gmail.com",
        badgeAdmin: true,
      }),
    );
    assert.doesNotMatch(imposterHeaderHtml, /data-pererinha-identity="true"/);
    assert.match(imposterHeaderHtml, /\/assets\/badges\/admin-diamond\.webp/);

    // Official Pererinha without badges gets signature + crown inside <h1> without any role badges
    const officialNoBadgesHtml = renderToString(
      React.createElement(ProfileIdentityHeader, {
        name: "Matheus Pererinha",
        nick: "pererinha",
        bio: "Criador do Hikari Animes.",
        image: null,
        isOwner: false,
        followersCount: 100,
        followingCount: 10,
        favorites: [],
        onOpenFollowers: () => {},
        onOpenFollowing: () => {},
        userId: "pererinha_id",
        badgeH: false,
        badgeAdmin: false,
        badgeNexus: false,
      }),
    );
    assert.match(officialNoBadgesHtml, /<h1[^>]*>.*data-pererinha-identity="true"/);
    assert.match(officialNoBadgesHtml, /data-size="lg"/);
    assert.doesNotMatch(officialNoBadgesHtml, /\/assets\/badges\//);

    // Official Pererinha with badges shows both signature and independent badges
    const officialWithBadgesHtml = renderToString(
      React.createElement(ProfileIdentityHeader, {
        name: "Matheus Pererinha",
        nick: "pererinha",
        bio: "Criador do Hikari Animes.",
        image: null,
        isOwner: false,
        followersCount: 100,
        followingCount: 10,
        favorites: [],
        onOpenFollowers: () => {},
        onOpenFollowing: () => {},
        userId: "pererinha_id",
        badgeH: true,
        badgeAdmin: true,
        badgeNexus: false,
      }),
    );
    assert.match(officialWithBadgesHtml, /data-pererinha-identity="true"/);
    assert.match(officialWithBadgesHtml, /\/assets\/badges\/h-emblem\.webp/);
    assert.match(officialWithBadgesHtml, /\/assets\/badges\/admin-diamond\.webp/);
  });

  it("defines metallic luster and reduced-motion CSS safeguards without sweep-bar or gold colors in styles.css", () => {
    const cssPath = path.resolve(process.cwd(), "src/styles.css");
    const css = fs.readFileSync(cssPath, "utf8");
    const pererinhaSectionStart = css.indexOf("PERERINHA — IDENTIDADE PESSOAL");
    const pererinhaSectionEnd = css.indexOf("HIKARI — SELOS DE IDENTIDADE DE PERFIL");
    assert.ok(pererinhaSectionStart !== -1 && pererinhaSectionEnd > pererinhaSectionStart);
    const block = css.slice(pererinhaSectionStart, pererinhaSectionEnd);

    assert.match(block, /\.pererinha-metallic-luster/);
    assert.match(block, /\.pererinha-edge-rim-luster/);
    assert.match(block, /\.pererinha-crystal-glint-a/);
    assert.doesNotMatch(block, /pererinhaMetallicSweep|pererinhaLightSweep|pererinha-svg-sheen/);
    assert.match(block, /prefers-reduced-motion:\s*reduce/);
    assert.doesNotMatch(block, /#D9A441|#FFE8A3|#91621E|217,\s*164,\s*65/i);
  });
});
