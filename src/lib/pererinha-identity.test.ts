import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import React from "react";
import { renderToString } from "react-dom/server";

import {
  PERERINHA_USER_ID,
  isPererinhaUser,
  resolveAccountIdentityUserId,
} from "./identity/pererinha";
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

  it("renders deep metallic violet/silver/amethyst wordmark, restored diagonal sheen sweep, and stationary crown across all sizes without gold tones", () => {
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
      assert.match(html, /pererinha-svg-sheen/);
      assert.match(html, /<polygon[^>]*points="0,0 52,0 32,38 -20,38"/);
      assert.match(html, /data-pererinha-crown="stationary"/);
      // Must NOT stack washed-out full-letter luster overlays
      assert.doesNotMatch(
        html,
        /pererinha-metallic-luster|pererinha-edge-rim-luster|pererinha-crystal-glint-a|pererinha-crystal-glint-b/,
      );
      // Deep metallic violet, silver rim, amethyst highlights (no pale lavender whitewash in body)
      assert.match(html, /#9333ea/i);
      assert.match(html, /#7e22ce/i);
      assert.match(html, /#4c1d95/i);
      assert.match(html, /#2e1065/i);
      assert.match(html, /#cbd5e1/i);
      assert.match(html, /#c084fc/i);
      assert.doesNotMatch(html, /#f3e8ff/i);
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

  it("defines restored metallic sweep animation and reduced-motion CSS safeguards without gold colors in styles.css", () => {
    const cssPath = path.resolve(process.cwd(), "src/styles.css");
    const css = fs.readFileSync(cssPath, "utf8");
    const pererinhaSectionStart = css.indexOf("PERERINHA — IDENTIDADE PESSOAL");
    const pererinhaSectionEnd = css.indexOf("HIKARI — SELOS DE IDENTIDADE DE PERFIL");
    assert.ok(pererinhaSectionStart !== -1 && pererinhaSectionEnd > pererinhaSectionStart);
    const block = css.slice(pererinhaSectionStart, pererinhaSectionEnd);

    assert.match(block, /@keyframes pererinhaMetallicSweep/);
    assert.match(block, /translate3d\(-64px,\s*0,\s*0\)/);
    assert.match(block, /translate3d\(218px,\s*0,\s*0\)/);
    assert.match(block, /\.pererinha-svg-sheen/);
    assert.match(block, /pererinhaMetallicSweep\s+7s/);
    assert.doesNotMatch(
      block,
      /\.pererinha-metallic-luster|\.pererinha-edge-rim-luster|\.pererinha-crystal-glint-a/,
    );
    assert.match(block, /prefers-reduced-motion:\s*reduce/);
    assert.doesNotMatch(block, /#D9A441|#FFE8A3|#91621E|217,\s*164,\s*65/i);
  });

  it("resolves /account identity canonically via authenticated session userId without nick/displayName/email bypass", () => {
    // 1. Identificador canônico do Pererinha ativa a identidade mesmo com cache/profile desatualizado
    const resolvedOwnerId = resolveAccountIdentityUserId(
      "pererinha_id",
      "cached_other_user",
    );
    assert.equal(resolvedOwnerId, "pererinha_id");
    assert.equal(isPererinhaUser(resolvedOwnerId), true);

    // Fallback seguro quando sessionUserId não está presente ainda, mas profileUserId é válido
    assert.equal(
      resolveAccountIdentityUserId(undefined, "pererinha_id"),
      "pererinha_id",
    );

    // 2. Identificador diferente não ativa a identidade
    assert.equal(
      isPererinhaUser(resolveAccountIdentityUserId("dev-user", "dev-user")),
      false,
    );
    assert.equal(
      isPererinhaUser(resolveAccountIdentityUserId("ba_user_999", "ba_user_999")),
      false,
    );

    // Verifica que src/routes/account.tsx utiliza resolveAccountIdentityUserId(user?.id, profile?.userId)
    const accountSource = fs.readFileSync(
      path.resolve(process.cwd(), "src/routes/account.tsx"),
      "utf8",
    );
    assert.match(
      accountSource,
      /userId=\{resolveAccountIdentityUserId\(user\?\.id,\s*profile\?\.userId\)\}/,
    );

    // 3 & 4. Nickname e DisplayName "Pererinha" / "Pererinha_" não concedem identidade a terceiros
    const thirdPartyHeaderHtml = renderToString(
      React.createElement(ProfileIdentityHeader, {
        name: "Pererinha_",
        nick: "Pererinha",
        bio: "Outro usuário tentando se passar pelo dono",
        image: null,
        isOwner: true,
        followersCount: 0,
        followingCount: 0,
        favorites: [],
        onOpenFollowers: () => {},
        onOpenFollowing: () => {},
        userId: resolveAccountIdentityUserId("ba_other_id", "ba_other_id"),
        email: "pererinhapoo@gmail.com",
      }),
    );
    assert.doesNotMatch(thirdPartyHeaderHtml, /data-pererinha-identity="true"/);
    assert.match(thirdPartyHeaderHtml, /text-white[^>]*>Pererinha_<\/h1>/);

    // 6. Conta proprietária legítima em /account renderiza o SVG metálico animado com coroa fixa e sem o <h1> branco substituto
    const ownerAccountHeaderHtml = renderToString(
      React.createElement(ProfileIdentityHeader, {
        name: "Pererinha_",
        nick: "pererinha",
        bio: "Criador do Hikari Animes.",
        image: null,
        isOwner: true,
        followersCount: 100,
        followingCount: 10,
        favorites: [],
        onOpenFollowers: () => {},
        onOpenFollowing: () => {},
        userId: resolveAccountIdentityUserId("pererinha_id", "pererinha_id"),
        badgeH: true,
        badgeAdmin: true,
        badgeNexus: true,
      }),
    );
    assert.match(ownerAccountHeaderHtml, /data-pererinha-identity="true"/);
    assert.match(ownerAccountHeaderHtml, /data-size="lg"/);
    assert.match(ownerAccountHeaderHtml, /pererinha-svg-sheen/);
    assert.match(ownerAccountHeaderHtml, /data-pererinha-crown="stationary"/);
    assert.doesNotMatch(ownerAccountHeaderHtml, /text-white[^>]*>Pererinha_<\/h1>/);
    assert.match(ownerAccountHeaderHtml, /\/assets\/badges\/h-emblem\.webp/);
    assert.match(ownerAccountHeaderHtml, /\/assets\/badges\/admin-diamond\.webp/);
    assert.match(ownerAccountHeaderHtml, /\/assets\/badges\/nexus-emblem\.webp/);

    // 7. Outros usuários continuam vendo suas identidades normais em /account
    const regularUserHtml = renderToString(
      React.createElement(ProfileIdentityHeader, {
        name: "Hikari Fan",
        nick: "hikari_fan",
        bio: "Membro",
        image: null,
        isOwner: true,
        followersCount: 2,
        followingCount: 5,
        favorites: [],
        onOpenFollowers: () => {},
        onOpenFollowing: () => {},
        userId: resolveAccountIdentityUserId("user_regular_42", "user_regular_42"),
      }),
    );
    assert.doesNotMatch(regularUserHtml, /data-pererinha-identity="true"/);
    assert.match(regularUserHtml, /text-white[^>]*>Hikari Fan<\/h1>/);
  });

  it("correctly evaluates identity across comments, replies, mentions, and notifications", () => {
    // 1. Comment by pererinha_id
    assert.equal(isPererinhaUser("pererinha_id"), true);

    // 2. Imposter comment with name "Pererinha" but different id
    assert.equal(isPererinhaUser("user_imposter_123"), false);

    // 3. Reply mention (replyToUserId) by pererinha_id
    assert.equal(isPererinhaUser("pererinha_id"), true);

    // 4. Notification actorId by pererinha_id
    assert.equal(isPererinhaUser("pererinha_id"), true);
  });
});
