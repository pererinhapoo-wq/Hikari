import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import React from "react";
import { renderToString } from "react-dom/server";

import {
  PERERINHA_USER_ID,
  extractNotificationActorPrefix,
  isPererinhaUser,
  resolveAccountIdentityUserId,
  resolveReplyTargetIdentity,
} from "./identity/pererinha";
import {
  PererinhaIdentity,
  UserIdentityName,
} from "../components/ui/PererinhaIdentity";
import { VerifiedBadge } from "../components/ui/VerifiedBadge";
import { ProfileIdentityHeader } from "../components/profile/ProfileIdentityHeader";

describe("Pererinha Global Visual Identity", () => {
  it("identifies Pererinha exclusively by permanent userId (real Neon ID)", () => {
    assert.equal(PERERINHA_USER_ID, "8lEvwv6wHS1LAnzBzrQ32lUDPupXeEsN");
    assert.equal(isPererinhaUser("8lEvwv6wHS1LAnzBzrQ32lUDPupXeEsN"), true);
    assert.equal(isPererinhaUser(" 8lEvwv6wHS1LAnzBzrQ32lUDPupXeEsN "), true);

    assert.equal(isPererinhaUser("pererinha_id"), false);
    assert.equal(isPererinhaUser("tgMy0fqAwdtJG6KIwFIE6r50rIN9U1OA"), false);
    assert.equal(isPererinhaUser("pererinha"), false);
    assert.equal(isPererinhaUser("Pererinha"), false);
    assert.equal(isPererinhaUser("pererinhapoo@gmail.com"), false);
    assert.equal(isPererinhaUser("user_123"), false);
    assert.equal(isPererinhaUser(""), false);
    assert.equal(isPererinhaUser(null), false);
    assert.equal(isPererinhaUser(undefined), false);
  });

  it("renders deep metallic violet/silver wordmark in its own baseline-aligned SVG row, centered stationary gold crown above, and diagonal sheen sweep across all sizes", () => {
    const sizes = ["xs", "sm", "md", "lg"] as const;
    const expectedCrownClasses: Record<(typeof sizes)[number], RegExp> = {
      xs: /h-\[6\.5px\]\s+sm:h-\[7px\]\s+mb-\[0\.5px\]/,
      sm: /h-\[8px\]\s+sm:h-\[8\.5px\]\s+mb-\[1px\]/,
      md: /h-\[9\.5px\]\s+sm:h-\[10\.5px\]\s+mb-\[1\.5px\]/,
      lg: /h-\[13px\]\s+sm:h-\[15\.5px\]\s+lg:h-\[17px\]\s+mb-\[2px\]/,
    };
    const expectedWordmarkClasses: Record<(typeof sizes)[number], RegExp> = {
      xs: /h-\[11px\]\s+sm:h-\[11\.5px\]/,
      sm: /h-\[13px\]\s+sm:h-\[14px\]/,
      md: /h-\[15px\]\s+sm:h-\[16\.5px\]/,
      lg: /h-\[21px\]\s+sm:h-\[25px\]\s+lg:h-\[28px\]/,
    };

    for (const size of sizes) {
      const html = renderToString(
        React.createElement(PererinhaIdentity, { size }),
      );
      assert.match(html, /data-pererinha-identity="true"/);
      assert.match(html, new RegExp(`data-size="${size}"`));
      assert.match(html, /flex-col items-center/);
      assert.match(html, /pererinha-name-base/);
      assert.match(html, /Pererinha/);
      assert.match(html, /data-pererinha-crown="stationary"/);
      assert.match(html, /data-pererinha-crown-position="top-center"/);
      assert.match(html, /data-pererinha-crown-palette="gold"/);
      assert.match(html, /width="30"/);
      assert.match(html, /height="25"/);
      assert.match(html, /viewBox="158 5 30 25"/);
      assert.match(html, expectedCrownClasses[size]);
      assert.match(html, /data-pererinha-wordmark="true"/);
      assert.match(html, /width="157"/);
      assert.match(html, /height="31\.5"/);
      assert.match(html, /viewBox="1 5\.5 157 31\.5"/);
      assert.match(html, expectedWordmarkClasses[size]);
      assert.match(html, /pererinha-svg-sheen/);
      assert.match(html, /<polygon[^>]*points="0,0 52,0 32,38 -20,38"/);
      // Must NOT stack washed-out full-letter luster overlays
      assert.doesNotMatch(
        html,
        /pererinha-metallic-luster|pererinha-edge-rim-luster|pererinha-crystal-glint-a|pererinha-crystal-glint-b/,
      );
      // Deep metallic violet, silver rim for letters
      assert.match(html, /#9333ea/i);
      assert.match(html, /#7e22ce/i);
      assert.match(html, /#4c1d95/i);
      assert.match(html, /#2e1065/i);
      assert.match(html, /#cbd5e1/i);
      assert.match(html, /#c084fc/i);
      assert.doesNotMatch(html, /#f3e8ff/i);
      // Metallic gold/yellow palette for stationary crown + preserved amethyst gem
      assert.match(html, /#fde047/i);
      assert.match(html, /#eab308/i);
      assert.match(html, /#d9a441/i);
      assert.match(html, /#a16207/i);
      assert.match(html, /#452704/i);
      assert.match(html, /pererinhaGem-/);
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
        userId: PERERINHA_USER_ID,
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
    // Imposter named "Pererinha" with email/nick/badgeAdmin must NOT get Pererinha visual identity or animated avatar border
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
    assert.doesNotMatch(imposterHeaderHtml, /data-pererinha-avatar-border="true"/);
    assert.doesNotMatch(imposterHeaderHtml, /hikari-pererinha-avatar-border/);
    assert.match(imposterHeaderHtml, /\/assets\/badges\/admin-diamond\.webp/);

    // Official Pererinha without badges gets signature + centered gold crown + exclusive avatar border without any role badges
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
        userId: PERERINHA_USER_ID,
        badgeH: false,
        badgeAdmin: false,
        badgeNexus: false,
      }),
    );
    assert.match(officialNoBadgesHtml, /<h1[^>]*>.*data-pererinha-identity="true"/);
    assert.match(officialNoBadgesHtml, /data-size="lg"/);
    assert.match(officialNoBadgesHtml, /data-pererinha-avatar-frame="true"/);
    assert.match(officialNoBadgesHtml, /data-pererinha-avatar-border="true"/);
    assert.match(officialNoBadgesHtml, /hikari-pererinha-avatar-border/);
    assert.match(officialNoBadgesHtml, /inset-0/);
    assert.match(officialNoBadgesHtml, /rounded-2xl/);
    assert.doesNotMatch(officialNoBadgesHtml, /-inset-/);
    assert.doesNotMatch(officialNoBadgesHtml, /hikari-pererinha-avatar-sparkle/);
    assert.doesNotMatch(officialNoBadgesHtml, /ring-1 ring-purple-400\/20/);
    assert.match(officialNoBadgesHtml, /data-pererinha-badges-row="true"/);
    assert.match(officialNoBadgesHtml, /h-\[21px\] sm:h-\[25px\] lg:h-\[28px\]/);
    assert.match(officialNoBadgesHtml, /items-end/);
    assert.doesNotMatch(officialNoBadgesHtml, /\/assets\/badges\//);

    // Official Pererinha with badges shows signature, animated avatar border, and independent badges aligned cleanly
    const officialWithBadgesHtml = renderToString(
      React.createElement(ProfileIdentityHeader, {
        name: "Matheus Pererinha",
        nick: "pererinha",
        bio: "Criador do Hikari Animes.",
        image: null,
        isOwner: true,
        followersCount: 100,
        followingCount: 10,
        favorites: [],
        onOpenFollowers: () => {},
        onOpenFollowing: () => {},
        userId: PERERINHA_USER_ID,
        badgeH: true,
        badgeAdmin: true,
        badgeNexus: false,
      }),
    );
    assert.match(officialWithBadgesHtml, /data-pererinha-identity="true"/);
    assert.match(officialWithBadgesHtml, /data-pererinha-avatar-border="true"/);
    assert.match(officialWithBadgesHtml, /data-pererinha-badges-row="true"/);
    assert.match(officialWithBadgesHtml, /z-10/);
    assert.match(officialWithBadgesHtml, /\/assets\/badges\/h-emblem\.webp/);
    assert.match(officialWithBadgesHtml, /\/assets\/badges\/admin-diamond\.webp/);
  });

  it("defines metallic sweep, crown glint, avatar border sheen/sparkles, and reduced-motion CSS safeguards in styles.css", () => {
    const cssPath = path.resolve(process.cwd(), "src/styles.css");
    const css = fs.readFileSync(cssPath, "utf8");
    const pererinhaSectionStart = css.indexOf("PERERINHA — IDENTIDADE PESSOAL");
    const pererinhaSectionEnd = css.indexOf("HIKARI — SELOS DE IDENTIDADE DE PERFIL");
    assert.ok(pererinhaSectionStart !== -1 && pererinhaSectionEnd > pererinhaSectionStart);
    const block = css.slice(pererinhaSectionStart, pererinhaSectionEnd);

    assert.match(block, /@keyframes pererinhaMetallicSweep/);
    assert.match(block, /@keyframes pererinhaCrownGlint/);
    assert.match(block, /translate3d\(-64px,\s*0,\s*0\)/);
    assert.match(block, /translate3d\(218px,\s*0,\s*0\)/);
    assert.match(block, /\.pererinha-svg-sheen/);
    assert.match(block, /\.pererinha-crown-sheen/);
    assert.match(block, /pererinhaMetallicSweep\s+6s/);
    assert.doesNotMatch(
      block,
      /\.pererinha-metallic-luster|\.pererinha-edge-rim-luster|\.pererinha-crystal-glint-a/,
    );
    assert.match(block, /prefers-reduced-motion:\s*reduce/);

    const avatarBorderStart = css.indexOf("PERERINHA — BORDA METÁLICA DO AVATAR PRINCIPAL");
    const avatarBorderEnd = css.indexOf("HIKARI — ANIMAÇÃO DE BORDAS DOS BOTÕES DE SELOS");
    assert.ok(avatarBorderStart !== -1 && avatarBorderEnd > avatarBorderStart);
    const avatarBlock = css.slice(avatarBorderStart, avatarBorderEnd);
    assert.match(avatarBlock, /@keyframes hikariPererinhaAvatarSheen/);
    assert.doesNotMatch(avatarBlock, /hikariPererinhaAvatarSparkle|hikari-pererinha-avatar-sparkle/);
    assert.match(avatarBlock, /border-radius:\s*var\(--radius-2xl\)/);
    assert.match(avatarBlock, /\.hikari-pererinha-avatar-border::before/);
    assert.match(avatarBlock, /padding:\s*1px/);
    assert.doesNotMatch(avatarBlock, /box-shadow:/);
    assert.match(avatarBlock, /mask-composite:\s*exclude/);
    assert.match(avatarBlock, /prefers-reduced-motion:\s*reduce/);

    const verifiedSectionStart = css.indexOf("HIKARI — SELOS DE VERIFICADO");
    assert.ok(verifiedSectionStart !== -1);
    const verifiedBlock = css.slice(verifiedSectionStart, avatarBorderStart);
    assert.match(verifiedBlock, /@keyframes hikariVerifiedPererinhaSheen/);
    assert.match(verifiedBlock, /\.hikari-verified-pererinha-sheen/);
    assert.match(verifiedBlock, /prefers-reduced-motion:\s*reduce/);
  });

  it("resolves /account identity canonically via authenticated session userId without nick/displayName/email bypass", () => {
    // 1. Identificador canônico do Pererinha ativa a identidade mesmo com cache/profile desatualizado
    const resolvedOwnerId = resolveAccountIdentityUserId(
      PERERINHA_USER_ID,
      "cached_other_user",
    );
    assert.equal(resolvedOwnerId, PERERINHA_USER_ID);
    assert.equal(isPererinhaUser(resolvedOwnerId), true);

    // Fallback seguro quando sessionUserId não está presente ainda, mas profileUserId é válido
    assert.equal(
      resolveAccountIdentityUserId(undefined, PERERINHA_USER_ID),
      PERERINHA_USER_ID,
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
        userId: resolveAccountIdentityUserId(PERERINHA_USER_ID, PERERINHA_USER_ID),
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
    // 1. Comment by PERERINHA_USER_ID is recognized, while legacy pererinha_id is not
    assert.equal(isPererinhaUser(PERERINHA_USER_ID), true);
    assert.equal(isPererinhaUser("pererinha_id"), false);

    // 2. Imposter comment with name "Pererinha" but different id
    assert.equal(isPererinhaUser("user_imposter_123"), false);

    // 3. Reply mention (replyToUserId) resolution without fragile full-name match or false attribution
    assert.deepEqual(
      resolveReplyTargetIdentity({
        depth: 1,
        content: "Concordo muito com esse episódio!",
        parentUserId: PERERINHA_USER_ID,
        parentUserNick: "pererinha",
        parentUserName: "Matheus Pererinha",
      }),
      {
        replyToName: "Matheus Pererinha",
        replyToUserId: PERERINHA_USER_ID,
      },
    );

    assert.deepEqual(
      resolveReplyTargetIdentity({
        depth: 1,
        content: "@Matheus também achei incrível",
        parentUserId: PERERINHA_USER_ID,
        parentUserNick: "pererinha",
        parentUserName: "Matheus Pererinha",
      }),
      {
        replyToName: "Matheus",
        replyToUserId: PERERINHA_USER_ID,
      },
    );

    assert.deepEqual(
      resolveReplyTargetIdentity({
        depth: 1,
        content: "@pererinha boa análise!",
        parentUserId: PERERINHA_USER_ID,
        parentUserNick: "pererinha",
        parentUserName: "Matheus Pererinha",
      }),
      {
        replyToName: "pererinha",
        replyToUserId: PERERINHA_USER_ID,
      },
    );

    // Mencionar outro usuário em resposta depth === 1 nunca atribui identidade de Pererinha
    assert.deepEqual(
      resolveReplyTargetIdentity({
        depth: 1,
        content: "@terceiro_usuario concordo com você também",
        parentUserId: PERERINHA_USER_ID,
        parentUserNick: "pererinha",
        parentUserName: "Matheus Pererinha",
      }),
      {
        replyToName: "terceiro_usuario",
        replyToUserId: undefined,
      },
    );

    // Mencionar @pererinha quando o comentário pai é de outro usuário não concede PERERINHA_USER_ID
    assert.deepEqual(
      resolveReplyTargetIdentity({
        depth: 1,
        content: "@pererinha respondendo por aqui",
        parentUserId: "user_other_42",
        parentUserNick: "outro_user",
        parentUserName: "Outro Usuário",
      }),
      {
        replyToName: "pererinha",
        replyToUserId: undefined,
      },
    );

    // Profundidade > 1 mantém parentUserId canônico
    assert.deepEqual(
      resolveReplyTargetIdentity({
        depth: 2,
        content: "@Matheus resposta aninhada",
        parentUserId: PERERINHA_USER_ID,
        parentUserNick: "pererinha",
        parentUserName: "Matheus Pererinha",
      }),
      {
        replyToName: "Matheus Pererinha",
        replyToUserId: PERERINHA_USER_ID,
      },
    );

    // 4. Notification actor prefix extraction requires trusted actorId and supports displayName OR nick
    assert.deepEqual(
      extractNotificationActorPrefix({
        actorId: PERERINHA_USER_ID,
        actorName: "Matheus Pererinha",
        actorNick: "pererinha",
        message: "pererinha respondeu ao seu comentário.",
      }),
      {
        prefix: "pererinha",
        rest: " respondeu ao seu comentário.",
      },
    );

    assert.deepEqual(
      extractNotificationActorPrefix({
        actorId: PERERINHA_USER_ID,
        actorName: "Matheus Pererinha",
        actorNick: "pererinha",
        message: "@pererinha mencionou você em um episódio.",
      }),
      {
        prefix: "@pererinha",
        rest: " mencionou você em um episódio.",
      },
    );

    // Nunca inferir ator a partir do texto quando actorId estiver ausente
    assert.equal(
      extractNotificationActorPrefix({
        actorId: null,
        actorName: "Pererinha",
        actorNick: "pererinha",
        message: "Pererinha respondeu ao seu comentário.",
      }),
      null,
    );
    assert.equal(
      extractNotificationActorPrefix({
        actorId: "",
        actorName: "Pererinha",
        actorNick: "pererinha",
        message: "pererinha respondeu ao seu comentário.",
      }),
      null,
    );
  });

  it("gates EpisodeCommentsSection header, ProfileDropdownMenu, NotificationItemCard, and Admin panels strictly on canonical userId", () => {
    const commentsSectionSource = fs.readFileSync(
      path.resolve(process.cwd(), "src/components/comments/EpisodeCommentsSection.tsx"),
      "utf8",
    );
    // Cabeçalho da seção de comentários e menu de usuário autenticado usam isPererinhaUser(effectiveUserId)
    assert.equal(
      (commentsSectionSource.match(/isPererinhaUser\(effectiveUserId\)/g) ?? []).length >= 2,
      true,
    );
    assert.match(commentsSectionSource, /resolveReplyTargetIdentity\(/);
    assert.match(commentsSectionSource, /isPererinhaUser\(comment\.userId\)/);
    assert.match(commentsSectionSource, /isPererinhaUser\(replyToUserId\)/);

    const dropdownSource = fs.readFileSync(
      path.resolve(process.cwd(), "src/components/profile/ProfileDropdownMenu.tsx"),
      "utf8",
    );
    assert.match(dropdownSource, /isPererinhaUser\(user\.id\)/);
    assert.doesNotMatch(dropdownSource, /isPererinhaUser\(user\.primaryEmail/);

    const notificationsSource = fs.readFileSync(
      path.resolve(process.cwd(), "src/components/notifications/notification-item-card.tsx"),
      "utf8",
    );
    assert.match(notificationsSource, /isPererinhaUser\(notification\.actorId\)/);
    assert.match(notificationsSource, /extractNotificationActorPrefix\(/);

    const adminUsersSource = fs.readFileSync(
      path.resolve(process.cwd(), "src/routes/admin.users.tsx"),
      "utf8",
    );
    assert.match(adminUsersSource, /userId=\{roleChangeTarget\.user\.id\}/);
    assert.match(adminUsersSource, /isPererinhaUser\(selectedUser\.id\)/);
    assert.match(adminUsersSource, /isPererinhaUser\(u\.id\)/);

    const adminModerationSource = fs.readFileSync(
      path.resolve(process.cwd(), "src/routes/admin.moderation.tsx"),
      "utf8",
    );
    assert.match(adminModerationSource, /userId=\{report\.reportedUserId\}/);
    assert.match(adminModerationSource, /userId=\{report\.reporterUserId\}/);
    assert.match(adminModerationSource, /userId=\{ban\.userId\}/);
    assert.match(adminModerationSource, /userId=\{ban\.bannedBy\}/);
    assert.match(adminModerationSource, /userId=\{entry\.actorId\}/);
    assert.match(adminModerationSource, /userId=\{pendingAction\.comment\.userId\}/);
    assert.match(adminModerationSource, /userId=\{revokeTarget\?\.userId\}/);

    const adminFeedbackSource = fs.readFileSync(
      path.resolve(process.cwd(), "src/routes/admin.feedback.tsx"),
      "utf8",
    );
    assert.match(adminFeedbackSource, /userId=\{selectedFeedback\.userId\}/);

    // UserIdentityName utilizado nas telas administrativas preserva texto comum para outros IDs mesmo com nome "Pererinha"
    const adminImposterHtml = renderToString(
      React.createElement(UserIdentityName, {
        userId: "other_admin_user",
        fallbackName: "Pererinha",
        size: "xs",
        inline: true,
      }),
    );
    assert.doesNotMatch(adminImposterHtml, /data-pererinha-identity="true"/);
    assert.match(adminImposterHtml, />Pererinha</);
  });

  it("activates metallic sweep animation when animated=true and hides inactive sheen via opacity: 0", () => {
    const sizes = ["xs", "sm", "md", "lg"] as const;
    for (const size of sizes) {
      const animatedHtml = renderToString(
        React.createElement(PererinhaIdentity, { size, animated: true }),
      );
      assert.match(animatedHtml, /pererinha-svg-sheen\s+pererinha-svg-sheen-active/);

      const staticHtml = renderToString(
        React.createElement(PererinhaIdentity, { size, animated: false }),
      );
      assert.match(staticHtml, /pererinha-svg-sheen"/);
      assert.doesNotMatch(staticHtml, /pererinha-svg-sheen-active/);
    }

    const css = fs.readFileSync(path.resolve(process.cwd(), "src/styles.css"), "utf8");
    const inactiveRuleMatch = css.match(/\.pererinha-svg-sheen\s*\{[^}]*\}/);
    assert.ok(inactiveRuleMatch, "Expected .pererinha-svg-sheen rule in styles.css");
    assert.match(inactiveRuleMatch[0], /animation:\s*none;/);
    assert.match(inactiveRuleMatch[0], /opacity:\s*0;/);
  });

  it("keeps PererinhaIdentity animated in comments, comment user menu, and Home ProfileDropdownMenu, and renders exclusive purple VerifiedBadge in comments by canonical ID", () => {
    const commentsSectionSource = fs.readFileSync(
      path.resolve(process.cwd(), "src/components/comments/EpisodeCommentsSection.tsx"),
      "utf8",
    );

    // Every PererinhaIdentity usage in EpisodeCommentsSection (header button, user dropdown menu, comment author with/without nick, reply chip) must have animated enabled
    const commentIdentityTags =
      commentsSectionSource.match(/<PererinhaIdentity\b[^>]*\/>/g) ?? [];
    assert.equal(commentIdentityTags.length, 5);
    for (const tag of commentIdentityTags) {
      assert.match(
        tag,
        /\banimated\b/,
        `Expected PererinhaIdentity tag to enable animated sweep: ${tag}`,
      );
    }

    // Comments section imports VerifiedBadge and renders it alongside Pererinha comment author gated strictly by isPererinhaUser(comment.userId)
    assert.match(
      commentsSectionSource,
      /import\s*\{\s*VerifiedBadge\s*\}\s*from\s*["']@\/components\/ui\/VerifiedBadge["']/,
    );
    assert.match(
      commentsSectionSource,
      /isPererinhaUser\(comment\.userId\)\s*&&\s*\([\s\S]{0,320}<VerifiedBadge\s+userId=\{comment\.userId\}\s+size="xs"\s*\/>/,
    );

    // Home ProfileDropdownMenu passes animated to PererinhaIdentity
    const dropdownSource = fs.readFileSync(
      path.resolve(process.cwd(), "src/components/profile/ProfileDropdownMenu.tsx"),
      "utf8",
    );
    const dropdownIdentityTags =
      dropdownSource.match(/<PererinhaIdentity\b[^>]*\/>/g) ?? [];
    assert.equal(dropdownIdentityTags.length, 1);
    assert.match(dropdownIdentityTags[0], /\bsize="md"/);
    assert.match(dropdownIdentityTags[0], /\banimated\b/);

    // Verify rendered VerifiedBadge at size="xs" for Pererinha vs non-Pererinha impersonators
    const pererinhaCommentBadgeHtml = renderToString(
      React.createElement(VerifiedBadge, {
        userId: PERERINHA_USER_ID,
        size: "xs",
      }),
    );
    assert.match(pererinhaCommentBadgeHtml, /data-verified-badge="pererinha"/);
    assert.match(pererinhaCommentBadgeHtml, /data-verified-animated="true"/);
    assert.match(pererinhaCommentBadgeHtml, /#A855F7/i);
    assert.match(pererinhaCommentBadgeHtml, /hikari-verified-pererinha-svg/);
    assert.match(pererinhaCommentBadgeHtml, /hikari-verified-pererinha-sheen/);

    const imposterCommentBadgeHtml = renderToString(
      React.createElement(VerifiedBadge, {
        userId: "user_imposter_pererinha",
        size: "xs",
      }),
    );
    assert.equal(imposterCommentBadgeHtml, "");

    // Verify animated avatar border stays restricted ONLY to ProfileIdentityHeader (never propagated to dropdowns, comments, connections, or notifications)
    assert.doesNotMatch(dropdownSource, /hikari-pererinha-avatar-border/);
    assert.doesNotMatch(commentsSectionSource, /hikari-pererinha-avatar-border/);
    const notificationsSource = fs.readFileSync(
      path.resolve(process.cwd(), "src/components/notifications/notification-item-card.tsx"),
      "utf8",
    );
    assert.doesNotMatch(notificationsSource, /hikari-pererinha-avatar-border/);
    const connectionsSource = fs.readFileSync(
      path.resolve(process.cwd(), "src/components/profile/ProfileConnectionsModal.tsx"),
      "utf8",
    );
    assert.doesNotMatch(connectionsSource, /hikari-pererinha-avatar-border/);
  });
});
