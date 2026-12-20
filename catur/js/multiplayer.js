// Chesster Multiplayer Online (PeerJS / WebRTC, tanpa server sendiri)
// Dua cara main berdua antar perangkat/browser:
//   1. Kode room: satu pemain buat room, pemain lain masuk dengan kode / tautan ?room=KODE
//   2. Cari Lawan: antrean slot peer tetap — pemain pertama mengklaim slot antrean
//      sebagai host, pemain berikutnya yang gagal klaim otomatis gabung ke host itu.
//      Kalau host sudah dapat lawan (penuh), pencari lanjut ke slot berikutnya.
// Mode lawan bot yang lama tidak diubah sama sekali.

(function () {
  'use strict';

  const PEER_PREFIX = 'chesster-kevin-';
  const QUEUE_SLOTS = 12; // jumlah pasangan yang bisa antre bersamaan
  const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // tanpa huruf mirip (I, L, O, 0, 1)

  function randomCode(len) {
    let out = '';
    for (let i = 0; i < len; i++) out += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
    return out;
  }

  // Nama/avatar dari lawan adalah data asing: bersihkan sebelum ditampilkan/disimpan.
  function cleanProfile(p) {
    p = p || {};
    const name = String(p.name || 'Pemain Online').replace(/[<>&"']/g, '').trim().slice(0, 20) || 'Pemain Online';
    const avatar = String(p.avatar || '♟️').replace(/[<>&"']/g, '').slice(0, 4) || '♟️';
    let elo = parseInt(p.elo, 10);
    if (!isFinite(elo)) elo = 1000;
    elo = Math.max(100, Math.min(4000, elo));
    return { name, avatar, elo };
  }

  class ChessterMultiplayer {
    constructor(app) {
      this.app = app;
      this.peer = null;
      this.conn = null;
      this.state = 'idle'; // idle | hosting | joining | searching | playing
      this.mode = null;    // 'room' | 'queue'
      this.isHost = false;
      this.roomCode = null;
      this.myColor = 'w';
      this.opponent = null;
      this.searchToken = 0; // dinaikkan untuk membatalkan pencarian/antrean
      this._waitGuest = null;
      this._waitStart = null;
      this._lastArenaStatus = '';
      this.bindUi();
      this.prefillRoomFromUrl();
    }

    // ---------- util ----------
    el(id) { return document.getElementById(id); }
    profile() {
      const u = this.app.user || {};
      return { name: u.username || 'Pemain', avatar: u.avatar || '♟️', elo: u.elo || 1000 };
    }
    colorPref() {
      const sel = this.el('mp-color-pref');
      return sel ? sel.value : 'w'; // 'w' | 'b' | 'random'
    }
    peerAvailable() { return typeof window.Peer === 'function'; }

    setStatus(text) {
      const el = this.el('mp-status');
      if (el) el.textContent = text;
    }
    toast(text) {
      if (this.app.showNavigationBlockedToast) this.app.showNavigationBlockedToast(text);
    }
    setBusy(busy) {
      ['mp-btn-search', 'mp-btn-create', 'mp-btn-join'].forEach(id => {
        const b = this.el(id);
        if (b) b.disabled = busy;
      });
      const cancel = this.el('mp-btn-cancel');
      if (cancel) cancel.style.display = busy ? 'block' : 'none';
    }

    openModal() {
      if (!this.app.user) { this.toast('Buat akun dulu ya, baru bisa main online.'); return; }
      this.el('multiplayer-modal')?.classList.add('active');
    }
    closeModal() { this.el('multiplayer-modal')?.classList.remove('active'); }

    bindUi() {
      this.el('btn-multiplayer')?.addEventListener('click', () => this.openModal());
      this.el('mp-btn-close')?.addEventListener('click', () => this.closeModal());
      this.el('mp-btn-create')?.addEventListener('click', () => this.createRoom());
      this.el('mp-btn-join')?.addEventListener('click', () => {
        const code = (this.el('mp-join-input')?.value || '').trim().toUpperCase();
        if (code) this.joinRoom(code);
        else this.setStatus('Masukkan kode room dari temanmu dulu ya.');
      });
      this.el('mp-join-input')?.addEventListener('keydown', e => {
        if (e.key === 'Enter') this.el('mp-btn-join')?.click();
      });
      this.el('mp-btn-search')?.addEventListener('click', () => this.searchOpponent());
      this.el('mp-btn-cancel')?.addEventListener('click', () => this.cancelWaiting());
      this.el('mp-btn-copy-code')?.addEventListener('click', () => this.copyText(this.roomCode, 'Kode room disalin!'));
      this.el('mp-btn-copy-link')?.addEventListener('click', () => this.copyText(this.roomLink(), 'Tautan room disalin! Kirim ke temanmu.'));
      this.el('arena-btn-rematch')?.addEventListener('click', () => this.requestRematch());
    }

    roomLink() {
      return `${window.location.origin}${window.location.pathname}?room=${this.roomCode}`;
    }

    async copyText(text, okMsg) {
      if (!text) return;
      try {
        await navigator.clipboard.writeText(text);
        this.setStatus(okMsg);
        this.toast(okMsg);
      } catch (e) {
        const ta = document.createElement('textarea');
        ta.value = text;
        document.body.appendChild(ta);
        ta.select();
        try { document.execCommand('copy'); this.setStatus(okMsg); this.toast(okMsg); }
        catch (err) { this.setStatus('Salin manual ya: ' + text); }
        ta.remove();
      }
    }

    prefillRoomFromUrl() {
      const code = new URLSearchParams(window.location.search).get('room');
      if (!code) return;
      const clean = code.trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
      if (!clean) return;
      const input = this.el('mp-join-input');
      if (input) input.value = clean;
      this.setStatus(`Kode room ${clean} sudah terisi. Tekan "Gabung Room" untuk main!`);
      // Kalau akun sudah ada dan tidak ada modal lain, langsung buka panel multiplayer.
      // Kalau belum ada akun, tunggu sampai akun/coach selesai dipilih.
      let tries = 0;
      const timer = setInterval(() => {
        tries++;
        const otherModal = document.querySelector('.modal-overlay.active');
        if (this.app.user && !otherModal) {
          clearInterval(timer);
          this.openModal();
        } else if (tries > 120) {
          clearInterval(timer);
        }
      }, 1000);
    }

    // ---------- PeerJS dasar ----------
    // Klaim sebuah id peer sebagai host. Menolak bila id sudah dipakai (unavailable-id).
    claimHost(peerId) {
      return new Promise((resolve, reject) => {
        const peer = new window.Peer(peerId);
        const timer = setTimeout(() => { cleanup(); try { peer.destroy(); } catch (e) {} reject(new Error('timeout')); }, 15000);
        const cleanup = () => { clearTimeout(timer); peer.off('open', onOpen); peer.off('error', onError); };
        const onOpen = () => { cleanup(); resolve(peer); };
        const onError = err => { cleanup(); try { peer.destroy(); } catch (e) {} reject(err); };
        peer.on('open', onOpen);
        peer.on('error', onError);
      });
    }

    // Hubungi host di peerId sebagai tamu. Menolak bila host tidak ada / timeout.
    connectGuest(peerId, timeoutMs) {
      return new Promise((resolve, reject) => {
        const peer = new window.Peer();
        let settled = false;
        const fail = err => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          try { peer.destroy(); } catch (e) {}
          reject(err);
        };
        const timer = setTimeout(() => fail(new Error('timeout')), timeoutMs || 8000);
        peer.on('error', err => fail(err));
        peer.on('open', () => {
          const conn = peer.connect(peerId, {
            reliable: true,
            metadata: { profile: this.profile(), pref: this.colorPref(), mode: this.mode }
          });
          // Tampung pesan yang datang sebelum handler utama terpasang (cth 'start'/'full').
          conn._buffered = [];
          conn.on('data', data => { if (conn._buffered) conn._buffered.push(data); });
          conn.on('open', () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve({ peer, conn });
          });
          conn.on('error', err => fail(err));
        });
      });
    }

    send(obj) {
      if (!this.conn) return;
      if (this.conn.open) {
        try { this.conn.send(obj); } catch (e) { /* koneksi putus, ditangani onClose */ }
      } else {
        // Data 'hello' bisa tiba sebelum event open di sisi host: antrekan, jangan dibuang.
        const conn = this.conn;
        conn.on('open', () => { try { conn.send(obj); } catch (e) {} });
      }
    }

    teardown() {
      this.searchToken++;
      if (this._waitGuest) { this._waitGuest.reject(new Error('cancel')); this._waitGuest = null; }
      if (this._waitStart) { this._waitStart.reject(new Error('cancel')); this._waitStart = null; }
      try { this.conn && this.conn.close(); } catch (e) {}
      try { this.peer && this.peer.destroy(); } catch (e) {}
      this.conn = null;
      this.peer = null;
      this.state = 'idle';
      this.mode = null;
      this.isHost = false;
      this.roomCode = null;
      this.opponent = null;
      this.setBusy(false);
      const box = this.el('mp-room-box');
      if (box) box.style.display = 'none';
      const arenaBox = this.el('mp-arena-status');
      if (arenaBox) arenaBox.style.display = 'none';
      const rematchBtn = this.el('arena-btn-rematch');
      if (rematchBtn) rematchBtn.style.display = 'none';
    }

    cancelWaiting() {
      this.teardown();
      this.setStatus('Dibatalkan. Kamu bisa cari lawan lagi atau main lawan bot.');
    }

    guardReady() {
      if (!this.app.user) { this.toast('Buat akun dulu ya, baru bisa main online.'); return false; }
      if (!this.peerAvailable()) {
        this.setStatus('Mode online belum bisa dimuat (butuh internet untuk PeerJS). Mode lawan bot tetap bisa dimainkan.');
        return false;
      }
      if (this.state === 'playing') {
        this.setStatus('Kamu sedang bertanding online. Selesaikan dulu pertandingannya ya.');
        return false;
      }
      return true;
    }

    // ---------- mode 1: kode room ----------
    async createRoom() {
      if (!this.guardReady()) return;
      this.teardown();
      const token = ++this.searchToken;
      this.mode = 'room';
      this.state = 'hosting';
      this.setBusy(true);
      this.setStatus('Membuat room...');

      for (let attempt = 0; attempt < 6; attempt++) {
        if (token !== this.searchToken) return;
        const code = randomCode(6);
        try {
          const peer = await this.claimHost(PEER_PREFIX + 'room-' + code);
          if (token !== this.searchToken) { try { peer.destroy(); } catch (e) {} return; }
          this.peer = peer;
          this.isHost = true;
          this.roomCode = code;
          this.attachHostPeer(peer);
          const box = this.el('mp-room-box');
          if (box) box.style.display = 'block';
          const codeEl = this.el('mp-room-code');
          if (codeEl) codeEl.textContent = code;
          this.setStatus(`Room ${code} siap! Kirim kode/tautannya ke temanmu, lalu tunggu dia gabung...`);
          return;
        } catch (err) {
          if (err && err.type === 'unavailable-id') continue; // kode bentrok, coba kode lain
          if (token !== this.searchToken) return;
          this.teardown();
          this.setStatus('Gagal membuat room. Cek koneksi internetmu lalu coba lagi ya.');
          return;
        }
      }
      this.teardown();
      this.setStatus('Gagal membuat room (kode bentrok terus). Coba lagi ya.');
    }

    async joinRoom(code) {
      if (!this.guardReady()) return;
      this.teardown();
      const token = ++this.searchToken;
      this.mode = 'room';
      this.state = 'joining';
      this.setBusy(true);
      this.setStatus(`Menghubungi room ${code}...`);
      try {
        const { peer, conn } = await this.connectGuest(PEER_PREFIX + 'room-' + code, 10000);
        if (token !== this.searchToken) { try { peer.destroy(); } catch (e) {} return; }
        this.peer = peer;
        this.isHost = false;
        this.roomCode = code;
        await this.handshakeAsGuest(conn, token);
      } catch (err) {
        if (token !== this.searchToken) return;
        this.teardown();
        if (err && err.message === 'full') this.setStatus('Room itu sudah penuh (sudah ada 2 pemain). Minta kode room baru ke temanmu.');
        else if (err && err.type === 'peer-unavailable') this.setStatus(`Room ${code} tidak ditemukan. Cek lagi kodenya, dan pastikan temanmu sudah membuat room.`);
        else this.setStatus('Gagal gabung room. Cek kode dan koneksi internetmu, lalu coba lagi.');
      }
    }

    // ---------- mode 2: cari lawan otomatis (antrean slot) ----------
    async searchOpponent() {
      if (!this.guardReady()) return;
      this.teardown();
      const token = ++this.searchToken;
      this.mode = 'queue';
      this.state = 'searching';
      this.setBusy(true);
      this.setStatus('Mencari lawan online...');

      for (let slot = 0; slot < QUEUE_SLOTS; slot++) {
        if (token !== this.searchToken) return;
        const slotId = PEER_PREFIX + 'queue-' + slot;
        this.setStatus(`Mencari lawan online... (antrean ${slot + 1}/${QUEUE_SLOTS})`);

        // Coba klaim slot ini sebagai host antrean.
        let hostPeer = null;
        try {
          hostPeer = await this.claimHost(slotId);
        } catch (err) {
          if (token !== this.searchToken) return;
          if (!err || err.type !== 'unavailable-id') continue; // slot bermasalah, lanjut slot berikut
        }

        if (hostPeer) {
          // Kita host antrean: tunggu pemain berikutnya gabung (sampai dibatalkan).
          if (token !== this.searchToken) { try { hostPeer.destroy(); } catch (e) {} return; }
          this.peer = hostPeer;
          this.isHost = true;
          this.attachHostPeer(hostPeer);
          this.setStatus('Menunggu lawan... Kamu di antrean, pemain berikutnya yang mencari akan otomatis ketemu kamu.');
          try {
            await new Promise((resolve, reject) => { this._waitGuest = { resolve, reject }; });
          } catch (e) {
            return; // dibatalkan
          }
          return; // pertandingan sudah dimulai oleh attachHostPeer
        }

        // Slot terisi host lain: gabung ke host itu.
        try {
          const { peer, conn } = await this.connectGuest(slotId, 7000);
          if (token !== this.searchToken) { try { peer.destroy(); } catch (e) {} return; }
          this.peer = peer;
          this.isHost = false;
          await this.handshakeAsGuest(conn, token);
          return; // ketemu lawan, pertandingan dimulai
        } catch (err) {
          if (token !== this.searchToken) return;
          // 'full' = host sudah dapat lawan; peer-unavailable/timeout = host sudah pergi.
          // Dua-duanya: lanjut ke slot antrean berikutnya.
          try { this.peer && this.peer.destroy(); } catch (e) {}
          this.peer = null;
          this.conn = null;
          continue;
        }
      }

      if (token !== this.searchToken) return;
      this.teardown();
      this.setStatus('Antrean lagi penuh. Tunggu sebentar lalu tekan Cari Lawan lagi ya.');
    }

    // ---------- jabat tangan & protokol ----------
    attachHostPeer(peer) {
      peer.on('connection', conn => {
        if (this.conn && this.conn.open) {
          // Sudah ada lawan (room/antrean penuh): tolak pendatang berikutnya.
          conn.on('open', () => {
            try { conn.send({ type: 'full' }); } catch (e) {}
            setTimeout(() => { try { conn.close(); } catch (e) {} }, 300);
          });
          return;
        }
        this.conn = conn;
        conn.on('open', () => {
          // Profil tamu bisa datang dari metadata koneksi; pesan 'hello' menyusul sebagai cadangan.
          const meta = conn.metadata || {};
          if (meta.profile) this.beginAsHost(cleanProfile(meta.profile), meta.pref);
        });
        conn.on('data', data => this.onData(data));
        conn.on('close', () => this.onConnClose());
        conn.on('error', () => this.onConnClose());
      });
      peer.on('error', err => {
        if (this.state !== 'playing') {
          this.setStatus('Koneksi online bermasalah. Coba lagi ya.');
        }
      });
      peer.on('disconnected', () => {
        // Putus dari server sinyal PeerJS: coba sambung lagi supaya id tetap terdaftar.
        try { peer.reconnect(); } catch (e) {}
      });
    }

    beginAsHost(guestProfile, guestPref) {
      if (this.state === 'playing') return;
      this.opponent = guestProfile;
      // Negosiasi warna: kalau pilihan beda, dua-duanya dapat maunya.
      // Kalau sama-sama mau warna yang sama, diundi. 'random' mengikuti lawan/undi.
      const myPref = this.colorPref();
      let myColor;
      if (myPref !== 'random' && guestPref && guestPref !== 'random' && myPref !== guestPref) myColor = myPref;
      else if (myPref !== 'random' && guestPref === myPref) myColor = Math.random() < 0.5 ? 'w' : 'b';
      else if (myPref !== 'random') myColor = myPref;
      else if (guestPref === 'w' || guestPref === 'b') myColor = guestPref === 'w' ? 'b' : 'w';
      else myColor = Math.random() < 0.5 ? 'w' : 'b';
      this.myColor = myColor;
      this.send({ type: 'start', hostColor: myColor, profile: this.profile() });
      this.startMatch();
      if (this._waitGuest) { this._waitGuest.resolve(); this._waitGuest = null; }
    }

    handshakeAsGuest(conn, token) {
      return new Promise((resolve, reject) => {
        this.conn = conn;
        const timer = setTimeout(() => {
          if (this._waitStart) { this._waitStart = null; reject(new Error('timeout')); }
        }, 10000);
        this._waitStart = {
          resolve: () => { clearTimeout(timer); resolve(); },
          reject: err => { clearTimeout(timer); reject(err); }
        };
        conn.on('data', data => this.onData(data));
        conn.on('close', () => this.onConnClose());
        conn.on('error', () => this.onConnClose());
        (conn._buffered || []).forEach(data => this.onData(data));
        conn._buffered = null;
        this.send({ type: 'hello', profile: this.profile(), pref: this.colorPref() });
        this.setStatus('Terhubung! Menunggu pertandingan dimulai...');
      });
    }

    startMatch() {
      this.state = 'playing';
      this.setBusy(false);
      this.closeModal();
      const opp = this.opponent || { name: 'Pemain Online', avatar: '♟️', elo: 1000 };
      this.app.startMultiplayerGame({
        color: this.myColor,
        opponent: {
          name: opp.name,
          avatar: opp.avatar,
          elo: opp.elo,
          title: null,
          country: '🌐',
          style: this.mode === 'queue' ? 'Multiplayer • Cari Lawan' : `Multiplayer • Room ${this.roomCode || ''}`.trim()
        }
      });
      const arenaBox = this.el('mp-arena-status');
      if (arenaBox) arenaBox.style.display = 'flex';
      this._lastArenaStatus = '';
      this.refreshArenaStatus();
      this.toast(`Ketemu ${opp.name}! Kamu main ${this.myColor === 'w' ? 'Putih' : 'Hitam'}.`);
    }

    onData(data) {
      if (!data || typeof data.type !== 'string') return;
      const app = this.app;
      switch (data.type) {
        case 'hello':
          if (this.isHost) this.beginAsHost(cleanProfile(data.profile), data.pref);
          break;
        case 'full':
          if (this._waitStart) { const w = this._waitStart; this._waitStart = null; w.reject(new Error('full')); }
          break;
        case 'start': {
          this.opponent = cleanProfile(data.profile);
          this.myColor = data.hostColor === 'w' ? 'b' : 'w';
          this.startMatch();
          if (this._waitStart) { const w = this._waitStart; this._waitStart = null; w.resolve(); }
          break;
        }
        case 'move':
          if (this.state === 'playing') app.applyRemoteMove(String(data.uci || ''), data.clocks);
          break;
        case 'resign':
          if (this.state === 'playing') {
            app.handleGameOver({ over: true, winner: this.myColor, reason: 'Lawan Menyerah (Resignation)' });
          }
          break;
        case 'timeout':
          if (this.state === 'playing' && data.loser && data.loser !== this.myColor) {
            app.handleGameOver({ over: true, winner: this.myColor, reason: 'Waktu Lawan Habis (Flagged)' });
          }
          break;
        case 'draw-offer':
          if (this.state === 'playing' && !app.matchOver) {
            const ok = confirm(`${(this.opponent && this.opponent.name) || 'Lawan'} menawarkan remis. Terima?`);
            if (ok) {
              this.send({ type: 'draw-accept' });
              app.handleGameOver({ over: true, winner: null, reason: 'Kesepakatan Bersama (Draw Agreed)' });
            } else {
              this.send({ type: 'draw-decline' });
            }
          }
          break;
        case 'draw-accept':
          if (this.state === 'playing') app.handleGameOver({ over: true, winner: null, reason: 'Kesepakatan Bersama (Draw Agreed)' });
          break;
        case 'draw-decline':
          this.toast('Lawan menolak tawaran remis. Lanjut bertanding!');
          break;
        case 'rematch-offer':
          if (this.conn && this.conn.open && app.matchOver) {
            const ok = confirm(`${(this.opponent && this.opponent.name) || 'Lawan'} mengajak rematch (warna ditukar). Terima?`);
            if (ok) {
              this.send({ type: 'rematch-accept' });
              this.startRematch();
            } else {
              this.send({ type: 'rematch-decline' });
            }
          }
          break;
        case 'rematch-accept':
          if (app.matchOver) this.startRematch();
          break;
        case 'rematch-decline':
          this.toast('Lawan menolak rematch.');
          break;
        case 'leave':
          this.setArenaStatus('Lawan sudah keluar dari pertandingan.');
          this.toast('Lawan sudah keluar.');
          break;
      }
    }

    onConnClose() {
      if (this.state === 'playing') {
        this.setArenaStatus('Koneksi lawan terputus. Kamu bisa menunggu, menyerah, atau kembali ke beranda.');
        this.toast('Koneksi lawan terputus.');
        const badge = this.el('bot-thinking-status');
        if (badge) badge.style.display = 'none';
      } else if (this.isHost && (this.state === 'hosting' || this.state === 'searching')) {
        // Tamu batal sebelum mulai: tetap menunggu tamu berikutnya.
        this.conn = null;
        this.setStatus(this.mode === 'queue'
          ? 'Menunggu lawan... Kamu di antrean, pemain berikutnya yang mencari akan otomatis ketemu kamu.'
          : `Room ${this.roomCode} siap! Menunggu temanmu gabung...`);
      }
    }

    // ---------- aksi dari app ----------
    onLocalMove(uci, clocks) {
      this.send({ type: 'move', uci, clocks });
      this.refreshArenaStatus();
    }
    notifyResign() { this.send({ type: 'resign' }); }
    notifyDrawOffer() { this.send({ type: 'draw-offer' }); this.toast('Tawaran remis dikirim ke lawan...'); }
    notifyTimeout(loserColor) { this.send({ type: 'timeout', loser: loserColor }); }
    notifyLeave() { this.send({ type: 'leave' }); }

    requestRematch() {
      if (!this.conn || !this.conn.open) {
        this.toast('Koneksi lawan sudah putus, rematch tidak bisa. Cari lawan lagi dari beranda ya.');
        return;
      }
      this.send({ type: 'rematch-offer' });
      this.setArenaStatus('Ajakan rematch terkirim, menunggu jawaban lawan...');
      this.toast('Ajakan rematch terkirim...');
    }

    startRematch() {
      document.getElementById('gameover-modal')?.classList.remove('active');
      this.myColor = this.myColor === 'w' ? 'b' : 'w'; // warna ditukar
      this.startMatch();
    }

    // ---------- status di arena ----------
    setArenaStatus(text) {
      const el = this.el('mp-arena-status-text');
      if (el && this._lastArenaStatus !== text) {
        this._lastArenaStatus = text;
        el.textContent = text;
      }
    }

    refreshArenaStatus() {
      if (!this.app.isMultiplayer || this.state !== 'playing') return;
      const app = this.app;
      const oppName = (this.opponent && this.opponent.name) || 'Lawan';
      const myTurn = app.game && app.game.turn === this.myColor;
      let text;
      if (app.matchOver) text = `Pertandingan selesai. Tekan Rematch untuk main lagi lawan ${oppName} (warna ditukar).`;
      else if (myTurn) text = `Online vs ${oppName} • Kamu ${this.myColor === 'w' ? 'Putih' : 'Hitam'} • Giliran kamu melangkah!`;
      else text = `Online vs ${oppName} • Kamu ${this.myColor === 'w' ? 'Putih' : 'Hitam'} • Menunggu langkah lawan...`;
      this.setArenaStatus(text);

      const badge = this.el('bot-thinking-status');
      if (badge) {
        if (!app.matchOver && !myTurn) {
          badge.textContent = `${oppName} sedang berpikir...`;
          badge.style.display = 'inline-flex';
        } else {
          badge.style.display = 'none';
        }
      }
      const rematchBtn = this.el('arena-btn-rematch');
      if (rematchBtn) rematchBtn.style.display = app.matchOver ? 'block' : 'none';
    }
  }

  document.addEventListener('DOMContentLoaded', () => {
    if (window.chessterApp) {
      window.chessterMultiplayer = new ChessterMultiplayer(window.chessterApp);
    }
  });
})();
