/* ============================================================
   vente.js — Stockfish Analysis · page de vente
   ------------------------------------------------------------
   Paiement réel par PayPal (bouton _xclick), enregistrement du
   bon de commande sur le Worker puis envoi du récapitulatif par
   e-mail. La clé de licence est générée par le vendeur dans
   l’admin Cloudflare, liée à un seul moteur (Lite ou Complet),
   et activée dans l’extension (cette page ne consomme aucune
   activation).
   ============================================================ */
(function () {
  'use strict';

  /* ------------------------------------------------------------------
     CONFIGURATION — coordonnées réelles du vendeur
     ------------------------------------------------------------------ */
  var CONFIG = {
    email: 'stockfish.analysis.licence@gmail.com',
    paypalBusiness: 'stockfish.analysis.licence@gmail.com',
    server: 'https://api.stockfish-license.workers.dev',
    delai: 'sous 24 h (souvent quelques heures)',
    lastEmailKey: 'sf_vente_last_email'
  };

  /* Les durées correspondent aux réglages de l’admin de licence
     (1 jour, 7 jours, 30 jours, 365 jours en personnalisé). */
  var PLANS = {
    jour: {
      id: 'jour',
      nom: 'Pass 24 h',
      prix: 1.99,
      duree: '24 heures',
      badge: '24 heures',
      per: '/ 24 h',
      adminDuree: '1 jour (24 h)'
    },
    semaine: {
      id: 'semaine',
      nom: 'Pass Semaine',
      prix: 11.99,
      duree: '7 jours',
      badge: '7 jours',
      per: '/ semaine',
      adminDuree: '7 jours'
    },
    mois: {
      id: 'mois',
      nom: 'Pass Mois',
      prix: 25,
      duree: '30 jours',
      badge: '30 jours',
      per: '/ mois',
      adminDuree: '30 jours'
    },
    an: {
      id: 'an',
      nom: 'Pass Année',
      prix: 70,
      duree: '365 jours',
      badge: '365 jours',
      per: '/ an',
      adminDuree: '365 jours (durée personnalisée)'
    }
  };

  /* Option payante : archive avec le moteur Stockfish 19 complet.
     Le ZIP complet (~76 Mo) est hébergé hors du site (MEGA) pour ne
     pas dépasser la limite de 25 Mio par fichier des hébergeurs statiques. */
  var MOTEUR_COMPLET = {
    nom: 'Moteur Stockfish 19 complet',
    prix: 2,
    taille: '76,4 Mo',
    url: 'https://mega.nz/file/ae5mXawY#uulxbk7ZHhXBc60NjGxfetiBYnOfi4Rt5B0vJO-c8Lo'
  };

  var FALLBACK_INCLUDES = [
    'Accès complet à l’extension Stockfish Analysis',
    'Analyse de vos parties Chess.com terminées',
    'Analyse en direct contre les bots Chess.com',
    'Moteur Stockfish 19 Lite local (WebAssembly)',
    'Clé de licence Lite pour 1 appareil, envoyée par e-mail'
  ];

  var modal = null;
  var current = null;      /* { planId, plan, email, order } */
  var lastFocus = null;

  /* ---------- Utilitaires ---------- */
  function $(sel, root) { return (root || document).querySelector(sel); }
  function $$(sel, root) {
    return Array.prototype.slice.call((root || document).querySelectorAll(sel));
  }

  function eur(n) {
    var r = Math.round(n * 100) / 100;
    return Math.abs(r - Math.round(r)) < 0.005
      ? String(Math.round(r))
      : r.toFixed(2).replace('.', ',');
  }
  function fmtPrice(n) { return eur(n) + '\u00a0€'; }
  function amountApi(n) { return (Math.round(n * 100) / 100).toFixed(2); }

  function pad2(n) { return (n < 10 ? '0' : '') + n; }

  function isValidEmail(value) {
    var s = String(value || '').trim();
    if (!s || s.length > 254) return false;
    return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(s);
  }

  function normalizeEmail(value) {
    return String(value || '').trim().toLowerCase();
  }

  function isValidPseudo(value) {
    var v = String(value || '').trim();
    return v.length >= 2 && v.length <= 40 && !/[\u0000-\u001f\u007f]/.test(v);
  }

  function normalizePseudo(value) {
    return String(value || '').trim();
  }

  function makeOrderRef(email, planId) {
    var now = new Date();
    var date = String(now.getFullYear()) + pad2(now.getMonth() + 1) + pad2(now.getDate());
    var seed = email + '|' + planId + '|' + now.getTime() + '|' + Math.random();
    var h = 0x811c9dc5;
    for (var i = 0; i < seed.length; i++) {
      h ^= seed.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    var code = (h >>> 0).toString(36).toUpperCase();
    while (code.length < 4) code = '0' + code;
    return 'CMD-' + date + '-' + code.slice(-4);
  }

  function getSavedEmail() {
    try { return window.localStorage.getItem(CONFIG.lastEmailKey) || ''; }
    catch (e) { return ''; }
  }

  function getSavedPseudo() {
    try { return window.localStorage.getItem(CONFIG.lastPseudoKey || 'sf_last_pseudo') || ''; }
    catch (e) { return ''; }
  }

  function saveSavedPseudo(value) {
    try { window.localStorage.setItem(CONFIG.lastPseudoKey || 'sf_last_pseudo', normalizePseudo(value)); }
    catch (e) { /* stockage local indisponible */ }
  }

  function saveEmail(email) {
    try { window.localStorage.setItem(CONFIG.lastEmailKey, email); }
    catch (e) { /* stockage indisponible (navigation privée, file://) */ }
  }

  function setText(sel, text) {
    var el = $(sel);
    if (el) el.textContent = text;
  }

  function copyText(text, okMessage) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () {
        toast(okMessage || 'Copié.');
      }).catch(function () { fallbackCopy(text, okMessage); });
    } else {
      fallbackCopy(text, okMessage);
    }
  }

  function fallbackCopy(text, okMessage) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-1000px';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
      toast(okMessage || 'Copié.');
    } catch (e) {
      toast('Copie impossible sur ce navigateur.', 'error');
    }
    ta.remove();
  }

  function toast(message, type) {
    var el = $('#toast');
    if (!el) return;
    el.textContent = message;
    el.className = 'toast show' + (type === 'error' ? ' error' : '');
    clearTimeout(toast.timer);
    toast.timer = setTimeout(function () {
      el.className = 'toast' + (type === 'error' ? ' error' : '');
    }, 3400);
  }

  /* ============================================================
     Échiquier décoratif du hero (position finale de l’Opéra)
     ============================================================ */
  var OPERA_FEN = '1n1Rkb1r/p4ppp/4q3/4p1B1/4P3/8/PPP2PPP/2K5 b k - 1 17';
  var GLYPHS = {
    k: '\u265A', q: '\u265B', r: '\u265C', b: '\u265D', n: '\u265E', p: '\u265F',
    K: '\u2654', Q: '\u2655', R: '\u2656', B: '\u2657', N: '\u2658', P: '\u2659'
  };

  function initHeroBoard() {
    var board = $('#heroBoard');
    if (!board) return;

    var ranks = OPERA_FEN.split(' ')[0].split('/');
    var grid = [];
    ranks.forEach(function (rank) {
      var row = [];
      for (var i = 0; i < rank.length; i++) {
        var ch = rank.charAt(i);
        if (/[1-8]/.test(ch)) {
          for (var n = 0; n < Number(ch); n++) row.push(null);
        } else {
          row.push(ch);
        }
      }
      grid.push(row);
    });

    var frag = document.createDocumentFragment();
    for (var r = 0; r < 8; r++) {
      for (var f = 0; f < 8; f++) {
        var sq = document.createElement('div');
        sq.className = 'sq ' + (((r + f) & 1) ? 'dark' : 'light');
        /* e8 : le roi noir est mat */
        if (r === 0 && f === 4) sq.className += ' check mate';
        var piece = grid[r] && grid[r][f];
        if (piece && GLYPHS[piece]) {
          var sp = document.createElement('span');
          sp.className = 'piece ' + (piece === piece.toUpperCase() ? 'w' : 'b');
          sp.textContent = GLYPHS[piece];
          sq.appendChild(sp);
        }
        frag.appendChild(sq);
      }
    }
    board.replaceChildren(frag);
  }

  /* ============================================================
     En-tête : menu mobile, état compact, année
     ============================================================ */
  function initHeader() {
    var header = $('#entete');
    var burger = $('#burger');
    var nav = $('#nav');

    function closeNav() {
      if (!nav || !burger) return;
      nav.classList.remove('ouvert');
      burger.classList.remove('ouvert');
      burger.setAttribute('aria-expanded', 'false');
      burger.setAttribute('aria-label', 'Ouvrir le menu');
    }

    if (burger && nav) {
      burger.addEventListener('click', function () {
        var open = nav.classList.toggle('ouvert');
        burger.classList.toggle('ouvert', open);
        burger.setAttribute('aria-expanded', open ? 'true' : 'false');
        burger.setAttribute('aria-label', open ? 'Fermer le menu' : 'Ouvrir le menu');
      });
      $$('a', nav).forEach(function (link) {
        link.addEventListener('click', closeNav);
      });
      document.addEventListener('keydown', function (e) {
        if (e.key === 'Escape' && nav.classList.contains('ouvert')) {
          closeNav();
          burger.focus();
        }
      });
    }

    if (header) {
      var onScroll = function () {
        header.classList.toggle('compact', window.scrollY > 24);
      };
      window.addEventListener('scroll', onScroll, { passive: true });
      onScroll();
    }

    var annee = $('#annee');
    if (annee) annee.textContent = String(new Date().getFullYear());
  }

  /* ============================================================
     Fenêtre de commande
     ============================================================ */
  function showPanel(name) {
    var map = {
      body: '#checkoutBody',
      done: '#checkoutDone',
      activate: '#checkoutActivate'
    };
    Object.keys(map).forEach(function (key) {
      var el = $(map[key]);
      if (el) el.hidden = key !== name;
    });
  }

  function focusPanel(name) {
    var map = { body: '#checkoutBody', done: '#checkoutDone', activate: '#checkoutActivate' };
    var panel = $(map[name]);
    if (panel && typeof panel.focus === 'function') {
      try { panel.focus({ preventScroll: true }); } catch (e) { panel.focus(); }
    }
  }

  function setScrollLock(on) {
    var root = document.documentElement;
    var sbw = Math.max(0, window.innerWidth - root.clientWidth);
    root.style.setProperty('--sbw', on ? sbw + 'px' : '0px');
    document.body.classList.toggle('checkout-open', on);
  }

  function rememberFocus(trigger) {
    var active = trigger || document.activeElement;
    if (modal && active && modal.contains(active)) return;
    lastFocus = active;
  }

  function openModal() {
    if (!modal) return;
    modal.hidden = false;
    setScrollLock(true);
  }

  function closeCheckout() {
    if (!modal || modal.hidden) return;
    modal.hidden = true;
    setScrollLock(false);
    if (lastFocus && typeof lastFocus.focus === 'function') {
      try { lastFocus.focus({ preventScroll: true }); } catch (e) {}
    }
    lastFocus = null;
  }

  /* ---------- Étape 1 : l’offre et l’e-mail ---------- */
  function renderCheckoutIncludes(planId, withAddon) {
    var list = $('#checkoutIncludes');
    if (!list) return;
    list.textContent = '';
    var src = $('#plan-' + planId + ' .plan__features');
    var items = src ? $$('li', src) : [];
    if (!items.length) {
      items = FALLBACK_INCLUDES.map(function (text) {
        return { textContent: text };
      });
    }
    items.forEach(function (li) {
      var clone = document.createElement('li');
      clone.textContent = li.textContent;
      list.appendChild(clone);
    });
    if (withAddon) {
      var extra = document.createElement('li');
      extra.className = 'checkout-includes__addon';
      extra.textContent = MOTEUR_COMPLET.nom + ' — archive ' + MOTEUR_COMPLET.taille + ' + clé Complet distincte';
      list.appendChild(extra);
    }
  }

  function isAddonChecked() {
    var input = $('#checkoutAddon');
    return !!(input && input.checked);
  }

  function updateCheckoutTotal() {
    if (!current) return;
    var p = current.plan;
    var addon = isAddonChecked();
    var total = p.prix + (addon ? MOTEUR_COMPLET.prix : 0);
    current.addon = addon;

    setText('#checkoutPrice', fmtPrice(total));
    setText('#checkoutNote', addon
      ? 'Paiement unique de ' + fmtPrice(total) + ' : ' + p.nom + ' (' + p.duree + ') + ' +
        MOTEUR_COMPLET.nom + ' (archive ' + MOTEUR_COMPLET.taille + ' + clé Complet distincte), sans reconduction.'
      : 'Paiement unique de ' + fmtPrice(p.prix) + ' — accès complet pendant ' +
        p.duree + ' avec une clé Lite, sans reconduction.');
    setText('#checkoutSubmit', 'Payer ' + fmtPrice(total) + ' avec PayPal');

    var label = $('.checkout-addon');
    if (label) label.classList.toggle('selected', addon);
    renderCheckoutIncludes(current.planId, addon);
  }

  function fillCheckout(planId) {
    var p = PLANS[planId];
    if (!p) return;

    var prefill = getSavedEmail();
    current = { planId: planId, plan: p, email: prefill, order: null, addon: false };

    setText('#checkoutEyebrow', 'Votre commande');
    setText('#checkoutTitre', p.nom);
    setText('#checkoutPlanName', 'Accès complet');
    setText('#checkoutBadge', p.badge);
    setText('#checkoutPer', p.per);

    var addonInput = $('#checkoutAddon');
    if (addonInput) addonInput.checked = false;
    updateCheckoutTotal();

    var form = $('#checkoutForm');
    var input = $('#checkoutEmail');
    var error = $('#checkoutError');
    var pseudoInput = $('#checkoutPseudo');
    var pseudoError = $('#checkoutPseudoError');
    if (form) form.reset();
    if (pseudoInput) {
      pseudoInput.value = getSavedPseudo();
      pseudoInput.classList.remove('invalid');
      pseudoInput.setAttribute('aria-invalid', 'false');
    }
    if (pseudoError) pseudoError.hidden = true;
    if (input) {
      input.value = prefill;
      input.classList.remove('invalid');
      input.setAttribute('aria-invalid', 'false');
    }
    if (error) error.hidden = true;

    showPanel('body');
  }

  function openCheckout(planId, trigger) {
    if (!modal || !PLANS[planId]) return;
    rememberFocus(trigger);
    fillCheckout(planId);
    openModal();
    var pseudoInput = $('#checkoutPseudo');
    var input = $('#checkoutEmail');
    var card = $('.checkout-card', modal);
    if (pseudoInput && !pseudoInput.value) {
      try { pseudoInput.focus({ preventScroll: true }); } catch (e) {}
    } else if (input && !input.value) {
      try { input.focus({ preventScroll: true }); } catch (e) {}
    } else if (card && typeof card.focus === 'function') {
      try { card.focus({ preventScroll: true }); } catch (e) {}
    }
  }

  /* ---------- Étape 2 : paiement PayPal + récapitulatif ---------- */
  function buildPaypalUrl(order) {
    var itemName = 'Stockfish Analysis - ' + order.planNom +
      (order.addon ? ' + moteur complet' : '') + ' (' + order.ref + ')';
    var params = [
      ['cmd', '_xclick'],
      ['business', CONFIG.paypalBusiness],
      ['item_name', itemName],
      ['amount', amountApi(order.total)],
      ['currency_code', 'EUR'],
      ['no_shipping', '1'],
      ['no_note', '0'],
      ['invoice', order.ref]
    ];
    /* L’e-mail saisi part avec le paiement : le champ « custom » est
       transmis au vendeur dans le détail de la transaction PayPal. */
    if (order.email || order.pseudo) params.push(['custom', (order.pseudo ? order.pseudo + ' | ' : '') + (order.email || '')]);
    params.push(['charset', 'utf-8']);
    return 'https://www.paypal.com/cgi-bin/webscr?' + params.map(function (p) {
      return p[0] + '=' + encodeURIComponent(p[1]);
    }).join('&');
  }

  /* Ouvre PayPal dans un nouvel onglet. Retourne false si le
     navigateur a bloqué l’ouverture (l’utilisateur peut alors
     cliquer sur le bouton de repli du panneau « commande prête »). */
  function openPaypalWindow(url) {
    var win = null;
    try { win = window.open(url, '_blank'); } catch (e) { win = null; }
    if (!win) return false;
    try { win.opener = null; } catch (e) { /* déjà isolé */ }
    return true;
  }

  function orderBody(order) {
    var lines = [
      'Bonjour,',
      '',
      'Je viens d’effectuer le paiement PayPal de ma commande :',
      '',
      '• Pseudo : ' + (order.pseudo || ''),
      '• Offre : ' + order.planNom + ' (' + order.duree + ')'
    ];
    if (order.addon) {
      lines.push('• Option : ' + order.addonNom + ' (+' + fmtPrice(order.addonPrix) +
        ', archive ' + MOTEUR_COMPLET.taille + ')');
      lines.push('• Moteurs : clé Lite pour le moteur Lite + clé Complet distincte pour le moteur Complet');
    }
    lines.push(
      '• Montant : ' + fmtPrice(order.total),
      '• Référence de commande : ' + order.ref,
      '• E-mail pour recevoir la clé : ' + order.email,
      '• Durée d’activation souhaitée : ' + order.adminDuree
    );
    if (order.addon && MOTEUR_COMPLET.url) {
      lines.push('• Archive complète : ' + MOTEUR_COMPLET.url);
    }
    lines.push(
      '',
      order.addon
        ? 'Merci de m’envoyer mes clés de licence Stockfish Analysis (clé Lite et clé Complet distincte), le lien de l’archive complète et son mode d’emploi.'
        : 'Merci de m’envoyer ma clé de licence Stockfish Analysis (clé Lite) et le mode d’emploi.',
      '',
      '— Envoyé depuis la page de vente Stockfish Analysis'
    );
    return lines.join('\n');
  }

  function buildMailto(order) {
    var subject = 'Commande ' + order.ref + ' — ' + order.planNom + ' — ' + fmtPrice(order.total);
    return 'mailto:' + CONFIG.email +
      '?subject=' + encodeURIComponent(subject) +
      '&body=' + encodeURIComponent(orderBody(order));
  }

  function renderDoneText(order) {
    var text = $('#checkoutDoneText');
    if (!text) return;
    text.textContent = '';
    text.appendChild(document.createTextNode('Votre commande '));
    var plan = document.createElement('strong');
    plan.textContent = order.planNom;
    text.appendChild(plan);
    if (order.addon) {
      text.appendChild(document.createTextNode(' + option '));
      var addon = document.createElement('strong');
      addon.textContent = 'moteur complet';
      text.appendChild(addon);
    }
    text.appendChild(document.createTextNode(' — '));
    var price = document.createElement('strong');
    price.textContent = fmtPrice(order.total);
    text.appendChild(price);
    text.appendChild(document.createTextNode(
      order.addon
        ? ' : votre clé Lite, votre clé Complet distincte et le lien de l’archive complète seront envoyés à '
        : ' : votre clé de licence Lite sera envoyée à '
    ));
    var email = document.createElement('strong');
    email.textContent = order.email;
    text.appendChild(email);
    text.appendChild(document.createTextNode('.'));
  }

  function renderMethods() {
    var list = $('#checkoutMethods');
    if (!list) return;
    list.textContent = '';

    var li = document.createElement('li');
    var name = document.createElement('b');
    name.textContent = 'PayPal';
    li.appendChild(name);

    var detail = document.createElement('span');
    detail.className = 'checkout-method__detail';
    detail.textContent = CONFIG.paypalBusiness;
    li.appendChild(detail);

    var note = document.createElement('small');
    note.textContent = 'Le bouton « Payer avec PayPal » ouvre le paiement sécurisé : montant, offre et référence de commande sont pré-remplis ; votre e-mail est transmis avec la commande. Chaque clé ne débloque qu’un seul moteur (Lite ou Complet).';
    li.appendChild(note);

    list.appendChild(li);
  }

  function showInstructions(order, opened) {
    current.order = order;
    saveEmail(order.email);

    renderDoneText(order);
    setText('#checkoutOrderRef', order.ref);
    setText('#checkoutDoneTrust', 'Délai habituel : ' + CONFIG.delai + ' · sans reconduction');

    var note = $('#checkoutOpenedNote');
    if (note) {
      note.className = 'checkout-opened' + (opened ? '' : ' warn');
      note.textContent = opened
        ? 'L’onglet PayPal s’est ouvert dans un nouvel onglet : montant, référence et e-mail sont joints à la commande.'
        : 'Votre navigateur a bloqué l’ouverture automatique de PayPal : cliquez sur le bouton « Payer ' +
          fmtPrice(order.total) + ' avec PayPal » ci-dessous.';
    }

    var payBtn = $('#checkoutPaypalBtn');
    if (payBtn) {
      payBtn.href = buildPaypalUrl(order);
      payBtn.textContent = 'Payer ' + fmtPrice(order.total) + ' avec PayPal';
    }
    var mailBtn = $('#checkoutMailBtn');
    if (mailBtn) mailBtn.href = buildMailto(order);

    var fullBox = $('#checkoutDownloadFull');
    if (fullBox) {
      var showFull = !!(order.addon && MOTEUR_COMPLET.url);
      fullBox.hidden = !showFull;
      var fullBtn = $('#checkoutDownloadFullBtn');
      if (fullBtn && showFull) fullBtn.href = MOTEUR_COMPLET.url;
    }

    renderMethods();
    showPanel('done');
    focusPanel('done');
  }

  /* Enregistre le bon de commande sur le Worker pour la page /commandes.
     Requête au mieux : le paiement PayPal s'ouvre sans attendre la réponse
     et un échec réseau ne bloque jamais le parcours d'achat. */
  function recordOrder(order) {
    if (!CONFIG.server || typeof window.fetch !== 'function') return;
    try {
      var pending = window.fetch(CONFIG.server + '/api/orders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ref: order.ref,
          pseudo: order.pseudo,
          email: order.email,
          planId: order.planId,
          addon: !!order.addon
        }),
        mode: 'cors',
        credentials: 'omit',
        keepalive: true
      });
      if (pending && typeof pending.catch === 'function') pending.catch(function () {});
    } catch (e) { /* le récapitulatif PayPal et l'e-mail restent disponibles */ }
  }

  function submitOrder(pseudo, email) {
    var p = current.plan;
    var addon = isAddonChecked();
    var total = p.prix + (addon ? MOTEUR_COMPLET.prix : 0);
    var order = {
      ref: makeOrderRef(email, current.planId),
      planId: current.planId,
      planNom: p.nom,
      addon: addon,
      addonNom: addon ? MOTEUR_COMPLET.nom : '',
      addonPrix: addon ? MOTEUR_COMPLET.prix : 0,
      total: total,
      duree: p.duree,
      adminDuree: p.adminDuree,
      pseudo: normalizePseudo(pseudo),
      email: normalizeEmail(email),
      date: new Date().toISOString()
    };
    current.pseudo = order.pseudo;
    current.email = order.email;
    saveSavedPseudo(order.pseudo);
    /* Le clic sur "Payer avec PayPal" valide le pseudo et l'e-mail, ouvre le paiement
       dans la foulée (coordonnées transmises avec la commande) et enregistre le
       bon de commande côté serveur pour la page /commandes. */
    var opened = openPaypalWindow(buildPaypalUrl(order));
    recordOrder(order);
    showInstructions(order, opened);
  }

  /* ---------- étape 3 : activation dans l'extension ---------- */
  function openActivation(trigger) {
    if (!modal) return;
    rememberFocus(trigger);
    showPanel('activate');
    openModal();
    var card = $('.checkout-card', modal);
    if (card && typeof card.focus === 'function') {
      try { card.focus({ preventScroll: true }); } catch (e) {}
    } else {
      focusPanel('activate');
    }
  }

  /* ============================================================
     FAQ : un seul panneau ouvert
     ============================================================ */
  function initFaq() {
    var items = $$('.faq-item');
    items.forEach(function (item) {
      item.addEventListener('toggle', function () {
        if (!item.open) return;
        items.forEach(function (other) {
          if (other !== item && other.open) other.open = false;
        });
      });
    });
  }

  /* ============================================================
     Branchements de la fenêtre de commande
     ============================================================ */
  function initCheckout() {
    modal = $('#checkoutModal');
    if (!modal) return;

    $$('.js-plan-cta').forEach(function (btn) {
      btn.addEventListener('click', function (e) {
        e.preventDefault();
        openCheckout(btn.dataset.plan, btn);
      });
    });

    $$('[data-open-activation]').forEach(function (btn) {
      btn.addEventListener('click', function (e) {
        e.preventDefault();
        openActivation(btn);
      });
    });

    var chip = $('#cleChip');
    if (chip) {
      chip.addEventListener('click', function () { openActivation(chip); });
    }

    var closeBtn = $('#checkoutClose');
    if (closeBtn) closeBtn.addEventListener('click', closeCheckout);
    var doneClose = $('#checkoutDoneClose');
    if (doneClose) doneClose.addEventListener('click', closeCheckout);
    var activationClose = $('#activationClose');
    if (activationClose) activationClose.addEventListener('click', closeCheckout);

    modal.addEventListener('click', function (e) {
      if (e.target === modal) closeCheckout();
    });

    /* Échap + piège à focus */
    modal.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') { e.preventDefault(); closeCheckout(); return; }
      if (e.key !== 'Tab') return;
      var focusables = $$('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])', modal)
        .filter(function (el) { return !el.disabled && !el.hidden && el.offsetParent !== null; });
      if (!focusables.length) return;
      var first = focusables[0];
      var last = focusables[focusables.length - 1];
      var active = document.activeElement;
      var card = $('.checkout-card', modal);
      if (e.shiftKey && (active === first || active === card)) {
        e.preventDefault(); last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault(); first.focus();
      }
    });

    /* Étape 1 : formulaire e-mail + option moteur complet */
    var addonInput = $('#checkoutAddon');
    if (addonInput) addonInput.addEventListener('change', updateCheckoutTotal);

    var form = $('#checkoutForm');
    var emailInput = $('#checkoutEmail');
    if (emailInput) {
      emailInput.addEventListener('input', function () {
        emailInput.classList.remove('invalid');
        emailInput.setAttribute('aria-invalid', 'false');
        var err = $('#checkoutError');
        if (err) err.hidden = true;
      });
    }
    if (form) {
      form.addEventListener('submit', function (e) {
        e.preventDefault();
        if (!current) return;
        var pseudoInput = $('#checkoutPseudo');
        var pseudoErr = $('#checkoutPseudoError');
        var pseudo = normalizePseudo(pseudoInput && pseudoInput.value);
        var email = normalizeEmail(emailInput && emailInput.value);
        var pseudoOk = isValidPseudo(pseudo);
        if (pseudoErr) pseudoErr.hidden = pseudoOk;
        if (pseudoInput) {
          pseudoInput.classList.toggle('invalid', !pseudoOk);
          pseudoInput.setAttribute('aria-invalid', String(!pseudoOk));
        }
        var ok = isValidEmail(email);
        var err = $('#checkoutError');
        if (err) err.hidden = ok;
        if (emailInput) {
          emailInput.classList.toggle('invalid', !ok);
          emailInput.setAttribute('aria-invalid', String(!ok));
        }
        if (!pseudoOk) {
          try { pseudoInput && pseudoInput.focus(); } catch (ex) {}
          return;
        }
        if (!ok) {
          try { emailInput && emailInput.focus(); } catch (ex) {}
          return;
        }
        saveSavedEmail(email);
        saveSavedPseudo(pseudo);
        submitOrder(pseudo, email);
      });
    }

    /* Étape 2 : bouton de repli PayPal + copie du récapitulatif */
    var payBtn = $('#checkoutPaypalBtn');
    if (payBtn) {
      payBtn.addEventListener('click', function () {
        var note = $('#checkoutOpenedNote');
        if (!note) return;
        note.className = 'checkout-opened';
        note.textContent = 'Paiement ouvert dans un nouvel onglet : montant, référence et e-mail sont joints à la commande.';
      });
    }

    var copyBtn = $('#checkoutCopyBtn');
    if (copyBtn) {
      copyBtn.addEventListener('click', function () {
        if (!current || !current.order) return;
        copyText(orderBody(current.order), 'Récapitulatif copié.');
      });
    }

    /* Retour aux offres depuis le panneau d’activation */
    var activationBack = $('#activationBack');
    if (activationBack) {
      activationBack.addEventListener('click', function () {
        closeCheckout();
        var target = $('#tarifs');
        if (target && target.scrollIntoView) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    }

    /* Copier l’adresse du serveur de licences */
    var copyServer = $('#activateCopyServer');
    if (copyServer) {
      copyServer.addEventListener('click', function () {
        copyText(CONFIG.server, 'Adresse du serveur copiée.');
      });
    }

    var serverEl = $('#activateServerUrl');
    if (serverEl) serverEl.textContent = CONFIG.server;
  }

  /* ============================================================
     Démarrage
     ============================================================ */
  function init() {
    initHeroBoard();
    initHeader();
    initFaq();
    initCheckout();
  }

  /* API publique facultative (liens externes, débogage) */
  window.Vente = {
    openCheckout: openCheckout,
    openActivation: openActivation,
    paypalUrl: function (planId, email, withComplet) {
      var p = PLANS[planId];
      if (!p) return '';
      var addon = !!withComplet;
      return buildPaypalUrl({
        ref: makeOrderRef(email || '', planId),
        planId: planId,
        planNom: p.nom,
        addon: addon,
        total: p.prix + (addon ? MOTEUR_COMPLET.prix : 0),
        duree: p.duree,
        email: email ? normalizeEmail(email) : ''
      });
    },
    config: CONFIG,
    plans: PLANS,
    addon: MOTEUR_COMPLET
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
