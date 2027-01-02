/* طبقة البيانات المشتركة (Supabase). لا تعمل إلا عند ملء config.js.
   القاعدة: الخادم هو المصدر؛ تُرسل العملية أولًا ثم يُعاد جلب البيانات. */
(() => {
  if (!(APP_CONFIG.backendMode === "supabase" && APP_CONFIG.supabaseUrl && APP_CONFIG.supabaseAnonKey)) {
    const note = () => {
      const card = document.querySelector("#authRoot .auth-card");
      if (card && !card.querySelector(".local-note")) {
        card.insertAdjacentHTML("beforeend", '<p class="local-note text-xs text-muted" style="margin-top:10px;">وضع التجربة: كل البيانات تبقى على هذا الجهاز فقط ولا تصل لأحد.</p>');
      }
    };
    new MutationObserver(note).observe(document.getElementById("authRoot"), { childList: true });
    note();
    return;
  }

  const BASE = APP_CONFIG.supabaseUrl.replace(/\/$/, "");
  const KEY = APP_CONFIG.supabaseAnonKey;
  const SYNTH = "@users.wainiyya.local";

  /* ---------- الاتصال والجلسة ---------- */
  const session = () => getCurrentSession();

  function explain(status, body) {
    const msg = (body && (body.msg || body.message || body.error_description || body.error)) || "";
    if (/[\u0600-\u06FF]/.test(msg)) return msg;
    if (/already registered/i.test(msg)) return "هذا البريد مسجل بالفعل.";
    if (/password/i.test(msg) && status === 422) return "كلمة المرور ضعيفة، اختر كلمة أطول.";
    if (status === 429) return "محاولات كثيرة، انتظر قليلًا ثم أعد المحاولة.";
    if (status === 401 || status === 403 || /row-level security/i.test(msg)) return "ليست لديك صلاحية لهذه العملية.";
    return `تعذر تنفيذ العملية (${status})${msg ? ": " + msg : ""}`;
  }

  async function call(path, { method = "GET", body, token, prefer } = {}) {
    let res;
    try {
      res = await fetch(BASE + path, {
        method,
        headers: {
          apikey: KEY,
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          "Content-Type": "application/json",
          ...(prefer ? { Prefer: prefer } : {})
        },
        body: body === undefined ? undefined : JSON.stringify(body)
      });
    } catch (e) {
      throw Object.assign(new Error("لا يوجد اتصال بالإنترنت أو بالخادم."), { offline: true });
    }
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (e) {}
    if (!res.ok) throw Object.assign(new Error(explain(res.status, data)), { status: res.status });
    return data;
  }

  let refreshing = null;
  async function freshToken() {
    const s = session();
    if (!s || !s.accessToken) throw new Error("انتهت الجلسة، سجّل الدخول من جديد.");
    if (Date.now() < (s.expiresAt || 0) - 60000) return s.accessToken;
    if (!refreshing) {
      refreshing = call("/auth/v1/token?grant_type=refresh_token", { method: "POST", body: { refresh_token: s.refreshToken } })
        .then((p) => {
          const now = session();
          if (!now || now.userId !== s.userId) throw new Error("انتهت الجلسة.");
          setCurrentSession({ ...now, accessToken: p.access_token, refreshToken: p.refresh_token, expiresAt: Date.now() + p.expires_in * 1000 });
          return p.access_token;
        })
        .catch((err) => {
          if (err.status === 400 || err.status === 401 || err.status === 403) signOutHere("انتهت الجلسة، سجّل الدخول من جديد.");
          throw err;
        })
        .finally(() => { refreshing = null; });
    }
    return refreshing;
  }

  const api = async (path, opts = {}) => call(path, { ...opts, token: await freshToken() });
  const select = (table, query) => api(`/rest/v1/${table}?${query}`);
  const insert = (table, row) => api(`/rest/v1/${table}`, { method: "POST", body: row, prefer: "return=representation" });
  async function update(table, query, patch) {
    const rows = await api(`/rest/v1/${table}?${query}`, { method: "PATCH", body: patch, prefer: "return=representation" });
    if (!rows || !rows.length) throw new Error("لم يُحفظ التغيير (لا تملك الصلاحية أو العنصر غير موجود).");
    return rows;
  }
  const remove = (table, query) => api(`/rest/v1/${table}?${query}`, { method: "DELETE" });

  /* ---------- الحسابات ---------- */
  const PROFILE = "id,name,username,email,phone,bio,avatar_char,role,status,warnings,created_at";
  const toUser = (p) => ({
    id: p.id, name: p.name, username: p.username, email: p.email || "", phone: p.phone || "",
    bio: p.bio || "عضو في مجتمع أثر ونور.", avatarChar: p.avatar_char || (p.name || "و")[0],
    role: p.role, status: p.status, createdAt: p.created_at
  });

  async function startSession(auth) {
    const rows = await call(`/rest/v1/users?id=eq.${auth.user.id}&select=${PROFILE}`, { token: auth.access_token });
    if (!rows || !rows[0]) throw new Error("لم يُعثر على ملف العضو. تأكد من تشغيل ملف قاعدة البيانات.");
    if (rows[0].status === "banned") throw new Error("هذا الحساب محظور حاليًا. تواصل مع إدارة المنصة.");
    const user = toUser(rows[0]);
    wipeShared();
    setCurrentSession({
      userId: user.id, user, accessToken: auth.access_token, refreshToken: auth.refresh_token,
      expiresAt: Date.now() + (auth.expires_in || 3600) * 1000
    });
    setTimeout(() => pull(true), 0);
    return user;
  }

  WainiyyaDB.register = async ({ name, username, email = "", phone = "", password, bio = "" }) => {
    const n = String(name || "").trim();
    const u = String(username || "").trim().toLowerCase().replace(/^@+/, "");
    const e = String(email || "").trim().toLowerCase();
    const ph = String(phone || "").trim().replace(/[\s\-()]/g, "");
    if (n.length < 2) throw new Error("يرجى إدخال اسم صحيح (حرفين على الأقل).");
    if (!/^[a-z0-9._-]{3,30}$/.test(u)) throw new Error("اسم المستخدم من 3 إلى 30 حرفًا (إنجليزي أو أرقام أو . _ -).");
    if (ph && !/^\+?[0-9]{8,15}$/.test(ph)) throw new Error("صيغة رقم الهاتف غير صحيحة (أو اتركه فارغًا).");
    if (!password || password.length < 6) throw new Error("كلمة المرور يجب أن تكون 6 أحرف على الأقل.");
    const taken = await call("/rest/v1/rpc/signup_conflict", { method: "POST", body: { p_username: u, p_phone: ph } });
    if (taken === "username") throw new Error("اسم المستخدم هذا محجوز بالفعل.");
    if (taken === "phone") throw new Error("رقم الهاتف هذا مسجل بحساب آخر.");
    const res = await call("/auth/v1/signup", { method: "POST", body: { email: e || u + SYNTH, password, data: { name: n, username: u, phone: ph, bio } } });
    if (!res.access_token) throw new Error("تم إنشاء الحساب. افتح رسالة التأكيد في بريدك ثم سجّل الدخول.");
    return startSession(res);
  };

  WainiyyaDB.login = async ({ identifier, password }) => {
    const raw = String(identifier || "").trim();
    if (!raw || !password) throw new Error("أدخل بيانات الدخول وكلمة المرور.");
    let email = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw) ? raw.toLowerCase() : "";
    if (!email) email = await call("/rest/v1/rpc/resolve_login_email", { method: "POST", body: { p_identifier: raw } });
    if (!email) throw new Error("لا يوجد حساب بهذا الاسم. إن كنت سجّلت ببريد إلكتروني فادخل بالبريد.");
    let res;
    try {
      res = await call("/auth/v1/token?grant_type=password", { method: "POST", body: { email, password } });
    } catch (err) {
      if (err.status === 400) throw new Error("بيانات الدخول أو كلمة المرور غير صحيحة (أو لم تؤكد بريدك بعد).");
      throw err;
    }
    return startSession(res);
  };

  WainiyyaDB.logout = () => {
    const s = session();
    setCurrentSession(null);
    wipeShared();
    saveState();
    if (s && s.accessToken) call("/auth/v1/logout", { method: "POST", token: s.accessToken }).catch(() => {});
  };
  WainiyyaDB.getActiveUser = () => { const s = session(); return (s && s.accessToken && s.user) || null; };
  WainiyyaDB.getAllUsersSafe = () => state.admin.members || [];
  WainiyyaDB.updateUserRecord = () => null;

  // العنصر المشترك لا يبقى على الجهاز بعد الخروج (عناوين الطلبات وغيرها)
  function wipeShared() {
    const def = getDefaultState();
    ["posts", "stories", "reels", "notifications", "sellerProducts", "submittedBooks", "reportedItems", "circles"].forEach((k) => { state[k] = []; });
    state.storeProducts = [];
    state.admin = def.admin;
    state.support.publicQs = [];
    state.support.anonQs = [];
    lastSnapshot = "";
    state.support.chatMessages = [];
    mine = [];
    inbox = [];
    openThread = null;
  }

  function signOutHere(message) {
    setCurrentSession(null);
    wipeShared();
    saveState();
    closeModal();
    authViewState = { mode: "login", error: message, success: "", showPass: false };
    renderAuthGate();
  }

  /* ---------- جلب البيانات ---------- */
  let lastSnapshot = "";
  let lastPull = 0;
  let pulling = null;
  let renderPending = false;

  const ago = (iso) => {
    const m = Math.floor((Date.now() - new Date(iso).getTime()) / 60000);
    if (m < 1) return "الآن";
    if (m < 60) return `منذ ${m} دقيقة`;
    if (m < 1440) return `منذ ${Math.floor(m / 60)} ساعة`;
    return new Date(iso).toLocaleDateString("ar-EG");
  };
  const localSet = (name) => {
    const key = `wainiyya_${name}_${(session() || {}).userId}`;
    let set;
    try { set = new Set(JSON.parse(localStorage.getItem(key)) || []); } catch (e) { set = new Set(); }
    return { set, save: () => { try { localStorage.setItem(key, JSON.stringify([...set])); } catch (e) {} } };
  };

  async function fetchAll() {
    const me = session().userId;
    const own = await select("users", `id=eq.${me}&select=${PROFILE}`);
    if (!own[0] || own[0].status === "banned") { signOutHere("تم إيقاف هذا الحساب. تواصل مع إدارة المنصة."); return null; }
    const role = own[0].role;
    const admin = role === "owner" || role === "moderator";
    const q = (t, query) => select(t, query);
    const [people, posts, comments, likes, stories, questions, products, books, news, orders, members, reports] = await Promise.all([
      api("/rest/v1/rpc/get_public_profiles", { method: "POST", body: {} }),
      q("posts", "select=id,user_id,category,title,body,image_style,created_at&order=created_at.desc&limit=100"),
      q("comments", "select=id,post_id,user_id,body,created_at&order=created_at.desc&limit=500"),
      q("likes", "select=target_id,user_id&limit=5000"),
      q("stories", "select=id,user_id,text_content,bg_style,created_at&order=created_at.desc&limit=50"),
      api("/rest/v1/rpc/get_public_support_questions", { method: "POST", body: {} }),
      q("products", "select=*&order=created_at.desc&limit=200"),
      q("books", "select=*&order=created_at.desc&limit=200"),
      q("announcements", "select=id,title,body,created_at&order=created_at.desc&limit=30"),
      admin ? q("orders", "select=*&order=created_at.desc&limit=200") : [],
      admin ? q("users", `select=${PROFILE}&order=created_at.desc&limit=1000`) : [],
      admin ? q("reports", "select=*&status=eq.pending&order=created_at.desc&limit=100") : []
    ]);
    return { me, own: own[0], admin, people, posts, comments, likes, stories, questions, products, books, news, orders, members, reports };
  }

  function apply(d) {
    const who = new Map(d.people.map((p) => [p.id, p]));
    const name = (id) => (who.get(id) || {}).name || "عضو";
    const count = (id) => d.likes.filter((l) => l.target_id === id).length;
    const liked = (id) => d.likes.some((l) => l.target_id === id && l.user_id === d.me);
    const saved = localSet("saved").set;
    const read = localSet("read").set;
    const seen = localSet("seen").set;

    const user = toUser(d.own);
    setCurrentSession({ ...session(), user });
    state.user = { ...state.user, ...user };
    state.currentRole = user.role;

    state.posts = d.posts.map((p) => ({
      id: p.id, authorId: p.user_id, author: name(p.user_id),
      role: ROLE_LABELS[(who.get(p.user_id) || {}).role] || "عضو أثر ونور",
      category: p.category, time: ago(p.created_at), title: p.title || "", body: p.body, cardBg: p.image_style || "",
      likes: count(p.id), liked: liked(p.id), saved: saved.has(p.id),
      comments: d.comments.filter((c) => c.post_id === p.id).reverse().map((c) => ({ id: c.id, author: name(c.user_id), text: c.body, time: ago(c.created_at) }))
    }));
    state.stories = d.stories.map((s) => ({
      id: s.id, author: name(s.user_id), avatar: (who.get(s.user_id) || {}).avatar_char || "و",
      time: ago(s.created_at), text: s.text_content, bg: s.bg_style || "#0f4d3b", seen: seen.has(s.id), replies: []
    }));
    const qs = d.questions.map((x) => ({
      id: x.id, isAnon: x.is_anonymous, anonName: x.anon_label || "سائل مجهول", author: x.user_id ? name(x.user_id) : "عضو",
      avatar: (who.get(x.user_id) || {}).avatar_char || "ع", time: ago(x.created_at), q: x.question_text,
      answer: x.answer_text || "", answeredBy: x.assigned_sheikh || "", likes: count(x.id)
    }));
    state.support.publicQs = qs.filter((x) => !x.isAnon);
    state.support.anonQs = qs.filter((x) => x.isAnon);

    const product = (p) => ({
      id: p.id, ownerId: p.seller_id, name: p.name, category: p.category, priceNum: Number(p.price_egp),
      price: `${Number(p.price_egp)} ج.م`, desc: p.description || "", icon: p.icon || "🎁", tag: p.tag || "جديد",
      status: p.status, image: p.image || "", bg: "linear-gradient(155deg,#0f4d3b,#07231b)"
    });
    state.storeProducts = d.products.filter((p) => p.status === "approved").map(product);
    state.sellerProducts = d.products.filter((p) => p.seller_id === d.me || p.status === "pending").map(product);
    state.submittedBooks = d.books.map((b) => ({
      id: b.id, ownerId: b.submitted_by, title: b.title, author: b.author, category: b.category,
      desc: b.description || "", image: b.image || "", link: /^https?:\/\//i.test(b.link || "") ? b.link : "", coverBg: b.cover_bg || "linear-gradient(155deg,#0f4d3b,#07231b)", status: b.status
    }));
    state.notifications = d.news.map((a) => ({ id: a.id, title: `إعلان: ${a.title}`, body: a.body, time: ago(a.created_at), read: read.has(a.id), tab: "home" }));

    state.admin = {
      ...getDefaultState().admin,
      announcements: d.news.map((a) => ({ id: a.id, title: a.title, body: a.body, time: ago(a.created_at), by: "الإدارة" }))
    };
    if (d.admin) {
      state.admin.members = d.members.map((m) => ({
        id: m.id, name: m.name, username: m.username, email: m.email || "@" + m.username, phone: m.phone || "",
        role: m.role, status: m.status, banned: m.status === "banned", warnings: m.warnings || 0, coins: 0, pagesToday: 0,
        joined: new Date(m.created_at).toLocaleDateString("ar-EG")
      }));
      state.admin.orders = d.orders.map((o) => ({
        id: o.id, customer: o.customer_name, phone: o.phone, address: o.address, payment: o.payment_method,
        product: o.items_json.map((i) => `${i.name} ×${i.qty}`).join("، "), total: `${Number(o.total_egp)} ج.م`, status: o.status
      }));
      const item = (table, id, kind, content, reason, by) => ({ id: `${table}:${id}`, refId: id, kind, content, reason, reporter: by, status: "pending" });
      state.admin.moderation = [
        ...d.books.filter((b) => b.status === "pending").map((b) => item("books", b.id, "كتاب", `${b.title} — ${b.author}`, b.description || "", name(b.submitted_by))),
        ...d.products.filter((p) => p.status === "pending").map((p) => item("products", p.id, "منتج بائع", `${p.name} (${Number(p.price_egp)} ج.م)`, p.description || "", name(p.seller_id))),
        ...d.reports.map((r) => {
          const post = d.posts.find((p) => p.id === r.target_id);
          return item("reports", r.id, r.kind, post ? `${post.title || ""}: ${post.body}` : "رسالة/بلاغ", r.reason, name(r.user_id));
        })
      ];
    }
    const visible = new Set(state.storeProducts.map((p) => p.id));
    state.cart = state.cart.filter((c) => visible.has(c.productId));
  }

  const typing = () => {
    const a = document.activeElement;
    if (a && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName) && a.type !== "range") return true;
    return [...document.querySelectorAll("#appMain textarea, #appMain form input[type=text]")].some((i) => i.value && i.value !== i.defaultValue);
  };
  function show() {
    if (typing()) { renderPending = true; return; }
    renderPending = false;
    updateHeaderMeta();
    renderApp();
  }

  function pull(force = false) {
    if (!WainiyyaDB.getActiveUser()) return Promise.resolve();
    if (pulling) return force ? pulling.then(() => pull(true)) : pulling;
    if (!force && Date.now() - lastPull < 20000) return Promise.resolve();
    lastPull = Date.now();
    const userId = session().userId;
    pulling = fetchAll()
      .then((d) => {
        if (!d || !session() || session().userId !== userId) return;
        const snapshot = JSON.stringify(d);
        if (snapshot === lastSnapshot && !renderPending) return;
        lastSnapshot = snapshot;
        apply(d);
        saveState();
        show();
      })
      .catch((err) => { if (force) showToast(err.message); })
      .finally(() => { pulling = null; });
    return pulling;
  }

  setInterval(() => { if (!document.hidden) pull(); }, 60000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) pull(); });
  document.addEventListener("click", (e) => { if (e.target.closest("[data-tab],[data-sec]")) setTimeout(() => pull(), 0); });

  /* ---------- العمليات ---------- */
  const me = () => session().userId;
  const val = (form, field) => (form.elements[field] ? form.elements[field].value.trim() : "");

  // الحقول الاختيارية تُرسل فقط إن وُجدت
  const extra = (f, ...names) => Object.fromEntries(names.map((n) => [n, val(f, n)]).filter(([, v]) => v));

  // ينفذ العملية، فإن نجحت يغلق النافذة ويعيد الجلب، وإن فشلت يُبقي ما كتبه المستخدم
  async function run(work, done, form) {
    const button = form && form.querySelector('[type="submit"]');
    if (button && button.disabled) return;
    if (button) button.disabled = true;
    try {
      const message = await work();
      if (form) {
        form.reset();
        if (document.activeElement) document.activeElement.blur();
        if (form.closest("#app") === null) closeModal();
      }
      lastSnapshot = "";
      await pull(true);
      renderApp();
      if (message !== false) showToast(typeof message === "string" ? message : done);
    } catch (err) {
      showToast(err.message || "تعذر تنفيذ العملية");
    } finally {
      if (button) button.disabled = false;
    }
  }

  const priceOf = (text) => parseFloat(String(text).replace(/[٠-٩]/g, (d) => "٠١٢٣٤٥٦٧٨٩".indexOf(d)).replace(/[^0-9.]/g, "")) || 0;

  const askQuestion = (form, anon) => run(
    () => insert("support_questions", { user_id: me(), is_anonymous: anon, anon_label: anon ? generateAnonName() : null, question_text: val(form, "q") }),
    anon ? "تم إرسال سؤالك دون إظهار اسمك 🔒" : "تم نشر سؤالك العام", form);

  const FORMS = {
    "post-public-q": (f) => askQuestion(f, false),
    "post-anon-q": (f) => askQuestion(f, true),
    "send-refute-anon": (f) => askQuestion(f, true),
    "new-post": (f) => { state.communityFilter = "الكل"; return run(() => insert("posts", { user_id: me(), title: val(f, "title"), body: val(f, "body"), category: val(f, "category"), image_style: val(f, "cardBg") }), "تم نشر مشاركتك", f); },
    "add-comment": (f) => run(() => insert("comments", { user_id: me(), post_id: f.dataset.post, body: val(f, "commentText") }), "تمت إضافة تعليقك", f),
    "add-story": (f) => run(() => insert("stories", { user_id: me(), text_content: val(f, "text"), bg_style: val(f, "bg") }), "تم نشر قصتك", f),
    "story-reply": (f) => { f.reset(); showToast("الردود على القصص غير متاحة بعد."); },
    "submit-report": (f) => run(() => insert("reports", { user_id: me(), kind: f.dataset.kind, target_id: f.dataset.id, reason: val(f, "reason") }), "تم إرسال البلاغ", f),
    "support-form": (f) => run(() => insert("reports", { user_id: me(), kind: "رسالة للإدارة", reason: val(f, "supportMsg") }), "وصلت رسالتك للإدارة", f),
    "admin-answer-q": (f) => run(() => api("/rest/v1/rpc/answer_question", { method: "POST", body: { p_id: f.dataset.id, p_answer: val(f, "answer"), p_sheikh: val(f, "sheikh") } }), "تم إرسال الإجابة", f),
    "admin-broadcast": (f) => run(() => insert("announcements", { author_id: me(), title: val(f, "title"), body: val(f, "body") }), "تم نشر الإعلان", f),
    "submit-library-book": (f) => run(() => insert("books", { submitted_by: me(), title: val(f, "title"), author: val(f, "author"), category: val(f, "category"), description: val(f, "desc"), cover_bg: val(f, "coverBg"), ...extra(f, "image", "link") }), "تم إرسال الكتاب للمراجعة", f),
    "submit-seller-product": (f) => {
      const price = priceOf(val(f, "price"));
      if (!price) { showToast("أدخل سعرًا صحيحًا"); return; }
      run(() => insert("products", { seller_id: me(), name: val(f, "name"), category: val(f, "category"), price_egp: price, description: val(f, "desc"), icon: val(f, "icon"), ...extra(f, "image") }), "تم إرسال منتجك للمراجعة", f);
    },
    "admin-save-product": (f) => {
      const price = priceOf(val(f, "price"));
      if (!price) { showToast("أدخل سعرًا صحيحًا"); return; }
      const idx = Number(f.dataset.idx);
      const row = { name: val(f, "name"), price_egp: price, tag: val(f, "tag") || "مميز", ...extra(f, "image") };
      const current = idx >= 0 ? state.storeProducts[idx] : null;
      run(() => current ? update("products", `id=eq.${current.id}`, row) : insert("products", { ...row, seller_id: me(), category: "هدايا", status: "approved" }), "تم حفظ المنتج", f);
    },
    "store-checkout": (f) => run(async () => {
      if (!state.cart.length) throw new Error("السلة فارغة");
      const rows = await insert("orders", {
        id: "new", user_id: me(), customer_name: val(f, "name"), phone: val(f, "phone"), address: val(f, "address"),
        payment_method: val(f, "payment"), total_egp: 0, items_json: state.cart.map((c) => ({ productId: c.productId, qty: c.qty }))
      });
      state.cart = [];
      saveState();
      setTimeout(() => openModal("تم استلام طلبك", `<div style="text-align:center;padding:12px 6px;"><div class="amiri-font text-gold" style="font-size:1.5rem;">رقم الطلب: ${escapeHtml(rows[0].id)}</div><p class="text-sm text-secondary mt-2">الإجمالي: <strong>${Number(rows[0].total_egp)} ج.م</strong> — الدفع عند الاستلام.</p><button class="btn btn-primary mt-3" data-action="close-modal">حسنًا</button></div>`), 50);
      return false;
    }, "", f),
    "edit-profile": (f) => run(async () => {
      const name = val(f, "name");
      if (!name) throw new Error("الاسم مطلوب");
      await update("users", `id=eq.${me()}`, { name, bio: val(f, "bio"), avatar_char: name[0] });
    }, "تم تحديث بياناتك", f),
    "admin-save-db-config": () => showToast("إعدادات الربط تُعدَّل من ملف config.js"),
    "send-support-msg": (f) => sendSupport(val(f, "msg"), f),
    "sx-reply": (f) => sendReply(f)
  };

  async function toggleLike(id) {
    const mine = await select("likes", `target_id=eq.${id}&user_id=eq.${me()}&select=target_id`);
    if (mine.length) await remove("likes", `target_id=eq.${id}&user_id=eq.${me()}`);
    else await insert("likes", { target_id: id, user_id: me() });
  }

  const member = (id) => state.admin.members.find((m) => m.id === id);

  const ACTIONS = {
    "toggle-like": (el) => run(() => toggleLike(el.dataset.post).then(() => false)),
    "like-public-q": (el) => run(() => toggleLike(el.dataset.id).then(() => false)),
    "toggle-save-post": (el) => {
      const s = localSet("saved");
      const id = el.dataset.post;
      if (s.set.has(id)) s.set.delete(id); else s.set.add(id);
      s.save();
      const p = state.posts.find((x) => x.id === id);
      if (p) p.saved = s.set.has(id);
      saveState();
      renderApp();
    },
    "admin-warn-member": (el) => { const m = member(el.dataset.id); if (m) run(() => update("users", `id=eq.${m.id}`, { warnings: m.warnings + 1 }), "تم تسجيل التحذير"); },
    "admin-toggle-ban": (el) => {
      const m = member(el.dataset.id);
      if (!m) return;
      if (m.id === me() || m.role === "owner") { showToast("لا يمكن حظر هذا الحساب"); return; }
      run(() => update("users", `id=eq.${m.id}`, { status: m.banned ? "active" : "banned" }), m.banned ? "تم فك الحظر" : "تم الحظر");
    },
    "admin-mod-action": (el) => {
      const [table, id] = el.dataset.id.split(":");
      const ok = el.dataset.decision === "approved";
      run(async () => {
        if (table === "reports") {
          const rows = await update("reports", `id=eq.${id}`, { status: ok ? "approved" : "removed" });
          const target = rows[0].target_id;
          if (!ok && /^[0-9a-f-]{36}$/i.test(target || "")) await remove("posts", `id=eq.${target}`);
        } else {
          await update(table, `id=eq.${id}`, { status: ok ? "approved" : "rejected" });
        }
      }, ok ? "تم الاعتماد" : "تم الرفض");
    },
    "admin-cycle-order": (el) => {
      const o = state.admin.orders.find((x) => x.id === el.dataset.id);
      if (!o) return;
      const cycle = ["جديد", "قيد التجهيز", "مكتمل"];
      const next = cycle[(cycle.indexOf(o.status) + 1) % cycle.length];
      run(() => update("orders", `id=eq.${o.id}`, { status: next }), `حالة الطلب: ${next}`);
    },
    "admin-delete-product": (el) => {
      if (!confirm("إخفاء هذا المنتج من المتجر؟")) return;
      closeModal();
      run(() => update("products", `id=eq.${el.dataset.id}`, { status: "rejected" }), "تم إخفاء المنتج");
    },
    "send-quick-reply": (el) => sendSupport(el.dataset.text),
    "set-chat-mode": (el) => { state.support.chatMode = el.dataset.mode; saveState(); renderApp(); },
    "sx-open": (el) => openInboxThread(el.dataset.id),
    "sx-handled": (el) => api("/rest/v1/rpc/support_handled", { method: "POST", body: { p_thread: el.dataset.id } })
      .then(() => { el.remove(); return loadChat(); }).catch((err) => showToast(err.message)),
    "sx-delete": () => {
      if (!confirm("حذف كل رسائل هذه المحادثة نهائيًا، بما فيها ردود الفريق؟")) return;
      api("/rest/v1/rpc/support_delete_mine", { method: "POST", body: { p_mode: state.support.chatMode } })
        .then(loadChat).then(() => showToast("تم حذف المحادثة")).catch((err) => showToast(err.message));
    },
    "start-support-call": () => showToast("المكالمات غير متاحة بعد. في الطوارئ اتصل بالإسعاف (123 في مصر).")
  };

  // مرحلة الالتقاط: تسبق معالجات الوضع المحلي وتمنعها
  document.addEventListener("submit", (e) => {
    const form = e.target;
    if (form.id === "authForgotForm") {
      e.preventDefault();
      e.stopImmediatePropagation();
      recover(form.elements.identifier.value.trim());
      return;
    }
    const handler = form.dataset && FORMS[form.dataset.form];
    if (!handler || !WainiyyaDB.getActiveUser()) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    handler(form);
  }, true);

  document.addEventListener("click", (e) => {
    const el = e.target.closest("[data-action]");
    if (!el) return;
    if (el.dataset.action === "admin-edit-product") {
      const p = state.storeProducts[Number(el.dataset.idx)];
      setTimeout(() => {
        const form = document.querySelector('[data-form="admin-save-product"]');
        if (p && form) form.insertAdjacentHTML("beforeend", `<button type="button" class="btn btn-danger mt-2" style="width:100%;" data-action="admin-delete-product" data-id="${p.id}">إخفاء المنتج من المتجر</button>`);
      }, 0);
    }
    if (el.dataset.action === "open-story-viewer") {
      const st = state.stories[Number(el.dataset.idx)];
      if (st) { const s = localSet("seen"); s.set.add(st.id); s.save(); }
    }
    const handler = ACTIONS[el.dataset.action];
    if (!handler || !WainiyyaDB.getActiveUser()) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    handler(el);
  }, true);

  document.addEventListener("click", (e) => {
    if (!e.target.closest('[data-action="mark-all-read"],[data-notif]')) return;
    setTimeout(() => {
      const s = localSet("read");
      state.notifications.filter((n) => n.read).forEach((n) => s.set.add(n.id));
      s.save();
    }, 0);
  });

  document.addEventListener("change", (e) => {
    if (!e.target.matches('[data-change="admin-change-role"]')) return;
    e.stopImmediatePropagation();
    const id = e.target.dataset.id;
    const role = e.target.value;
    e.target.blur();
    if (id === me()) { showToast("لا يمكنك تغيير رتبتك بنفسك"); renderApp(); return; }
    run(async () => {
      const rows = await update("users", `id=eq.${id}`, { role });
      if (rows[0].role !== role) throw new Error("لا تملك صلاحية تعديل هذه الرتبة");
    }, "تم تحديث الرتبة");
  }, true);

  /* ---------- محادثة الدعم الحقيقية ---------- */
  let mine = [];
  let inbox = [];
  let openThread = null;
  let sending = false;

  const isStaff = () => ["owner", "moderator", "sheikh"].includes(state.currentRole);
  const rpc = (name, body = {}) => api(`/rest/v1/rpc/${name}`, { method: "POST", body });
  const HELP = `الخط الساخن للدعم النفسي (وزارة الصحة): <a href="tel:16328" class="text-gold fw-700">16328</a> • الإسعاف: <a href="tel:123" class="text-gold fw-700">123</a>`;

  const bubbles = (list, isMine) => list.map((m) => `
    <div class="chat-msg ${m.from_staff ? "supporter" : "user"}">
      <div class="text-xs" style="opacity:0.75;margin-bottom:2px;">${m.from_staff ? "فريق الدعم" : isMine ? "أنت" : "العضو"} • ${escapeHtml(ago(m.created_at))}</div>
      <div style="white-space:pre-wrap;">${escapeHtml(m.body)}</div>
    </div>`).join("");

  function fill(box, html) {
    if (!box || box._html === html) return;
    box._html = html;
    box.innerHTML = html;
    box.scrollTop = box.scrollHeight;
  }

  function paintChat() {
    const list = mine.filter((m) => m.mode === state.support.chatMode).slice().reverse();
    fill(document.querySelector("#appMain #supportChatBox"),
      list.length ? bubbles(list, true) : `<p class="text-xs text-muted" style="text-align:center;">لا توجد رسائل بعد. اكتب ما تشعر به وسيرد عليك أحد أعضاء الفريق.</p>`);
    const waiting = inbox.filter((t) => t.waiting).length;
    fill(document.getElementById("sxList"), inbox.length ? inbox.map((t) => `
      <button class="btn btn-secondary mb-2" style="width:100%;text-align:right;display:block;${t.urgent ? "border-color:#ff7b7b;" : ""}" data-action="sx-open" data-id="${t.id}">
        <strong>${t.urgent ? "⚠️ عاجل — " : ""}${escapeHtml(t.label)}</strong> <span class="text-xs text-muted">${t.waiting ? "بانتظار الرد" : "تم الرد"} • ${escapeHtml(ago(t.last_at))}</span>
        <div class="text-xs text-secondary">${escapeHtml(t.last_body || "")}</div>
      </button>`).join("") : `<p class="text-xs text-muted">لا توجد محادثات.</p>`);
    const count = document.getElementById("sxCount");
    if (count) count.textContent = waiting ? `(${waiting} بانتظار الرد)` : "";
  }

  let seenWaiting = null;
  async function loadChat() {
    if (!WainiyyaDB.getActiveUser()) return;
    const userId = session().userId;
    const [own, all, thread] = await Promise.all([
      rpc("support_mine"), isStaff() ? rpc("support_inbox") : [], openThread ? rpc("support_thread", { p_thread: openThread }) : []
    ]);
    if (!session() || session().userId !== userId) return;
    mine = own;
    inbox = all;
    const latest = all.filter((t) => t.waiting).map((t) => t.last_at).sort().pop() || "";
    if (seenWaiting !== null && latest > seenWaiting) showToast("رسالة دعم جديدة بانتظار الرد");
    seenWaiting = latest > (seenWaiting || "") ? latest : seenWaiting || "";
    paintChat();
    if (openThread) fill(document.getElementById("sxThread"), bubbles(thread.slice().reverse(), false));
  }
  const refreshChat = () => loadChat().catch(() => {});

  async function sendSupport(text, form) {
    if (sending || !text.trim()) return;
    sending = true;
    try {
      const danger = await rpc("support_send", { p_mode: state.support.chatMode, p_body: text });
      if (form) form.reset();
      await refreshChat();
      if (danger) openModal("سلامتك أهم", `<p class="text-sm" style="line-height:1.9;">وصلت رسالتك للفريق، لكن الرد قد يتأخر. لا تبقَ وحدك الآن: اتصل فورًا وكلّم شخصًا قريبًا منك.</p><p class="text-sm" style="line-height:2.2;">${HELP}</p>`);
    } catch (err) {
      showToast(`لم تُرسل رسالتك: ${err.message}`);
    } finally {
      sending = false;
    }
  }

  function openInboxThread(id) {
    const t = inbox.find((x) => x.id === id);
    if (!t) return;
    openThread = id;
    openModal(`محادثة: ${escapeHtml(t.label)}`, `
      <div class="chat-box" id="sxThread" style="max-height:45vh;overflow-y:auto;"></div>
      <form data-form="sx-reply" data-id="${id}">
        <textarea name="reply" class="textarea-field mt-2 mb-2" rows="3" maxlength="2000" placeholder="اكتب ردك..." required></textarea>
        <button type="submit" class="btn btn-primary" style="width:100%;">إرسال الرد</button>
      </form>
      ${t.urgent ? `<button class="btn btn-secondary mt-2" style="width:100%;" data-action="sx-handled" data-id="${id}">تمت متابعة الحالة العاجلة</button>` : ""}`);
    refreshChat();
  }

  async function sendReply(form) {
    const button = form.querySelector('[type="submit"]');
    if (button.disabled) return;
    button.disabled = true;
    try {
      await rpc("support_reply", { p_thread: form.dataset.id, p_body: val(form, "reply") });
      form.reset();
      await refreshChat();
    } catch (err) {
      showToast(err.message);
    } finally {
      button.disabled = false;
    }
  }

  // تعديلات الواجهة بعد كل رسم
  function decorate() {
    if (!WainiyyaDB.getActiveUser()) return;
    // اسم المجيب يأتي من حسابه، فلا حاجة لقائمة الأسماء
    document.querySelectorAll('#appMain [data-form="admin-answer-q"] select').forEach((s) => s.remove());
    if (state.activeTab !== "support") return;
    const anonNote = document.querySelector("#appMain .privacy-banner-anon");
    if (anonNote) anonNote.innerHTML = "🔒 <strong>بدون اسمك:</strong> يُنشر سؤالك برقم عشوائي، ولا يرى الأعضاء ولا المشايخ من أنت. (مالك قاعدة البيانات يستطيع تقنيًا معرفة صاحبه.)";
    const area = runtime.supportArea || "public";
    if (area === "psych") {
      const box = document.querySelector("#appMain #supportChatBox");
      if (!box) return;
      const banner = document.querySelector("#appMain .privacy-banner-psych");
      if (banner) banner.innerHTML = `🌿 <strong>قبل أن تكتب:</strong> يقرأ رسائلك أعضاء من فريق الدعم (الإدارة والمشايخ) ويردون حين يتاح لهم، <strong>وليس فورًا ولا على مدار الساعة</strong>. هذا ليس علاجًا نفسيًا. إن كنت في خطر أو تفكر في إيذاء نفسك فلا تنتظر ردًا هنا.<br>${HELP}`;
      document.querySelector('#appMain [data-action="start-support-call"]')?.remove();
      const anon = document.querySelector('#appMain [data-action="set-chat-mode"][data-mode="anonymous"]');
      if (anon) anon.textContent = "بدون اسمك 🔒";
      box.parentElement.insertAdjacentHTML("beforeend", `<button class="btn btn-secondary mt-2" data-action="sx-delete">حذف محادثتي</button>`);
      if (isStaff()) box.closest(".islamic-card").insertAdjacentHTML("beforebegin", `<div class="islamic-card mb-3"><div class="fw-700 text-gold mb-2">صندوق فريق الدعم <span id="sxCount" class="text-xs"></span></div><div id="sxList" style="max-height:40vh;overflow-y:auto;"></div></div>`);
      paintChat();
    } else if (isStaff()) {
      const list = area === "anon" ? state.support.anonQs : state.support.publicQs;
      document.querySelectorAll(area === "anon" ? "#appMain .support-card-anon" : "#appMain .support-card-public").forEach((card, i) => {
        if (list[i] && !list[i].answer) card.insertAdjacentHTML("beforeend", `<form data-form="admin-answer-q" data-id="${list[i].id}"><textarea name="answer" class="textarea-field mt-2 mb-2" rows="2" placeholder="إجابتك (ستظهر باسمك)" required></textarea><button type="submit" class="btn btn-primary">إرسال الإجابة</button></form>`);
      });
    }
  }
  const baseRender = renderApp;
  renderApp = function () { baseRender(); decorate(); };

  const baseClose = closeModal;
  closeModal = function () { openThread = null; baseClose(); };

  let tick = 0;
  setInterval(() => {
    if (document.hidden || !WainiyyaDB.getActiveUser()) return;
    tick += 1;
    const watching = openThread || (state.activeTab === "support" && runtime.supportArea === "psych");
    if (watching || (isStaff() && tick % 4 === 0)) refreshChat();
  }, 8000);
  document.addEventListener("click", (e) => {
    if (e.target.closest('[data-tab="support"],[data-area="psych"]')) setTimeout(refreshChat, 0);
  });
  setTimeout(refreshChat, 500);

  /* ---------- استعادة كلمة المرور ---------- */
  async function recover(email) {
    authViewState.error = "";
    authViewState.success = "";
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      authViewState.error = "اكتب بريدك الإلكتروني. الحسابات المسجلة بدون بريد: تواصل مع الإدارة.";
    } else {
      try {
        await call(`/auth/v1/recover?redirect_to=${encodeURIComponent(location.origin + location.pathname)}`, { method: "POST", body: { email } });
        authViewState.success = "إن كان البريد مسجلًا فستصلك رسالة بها رابط الاستعادة.";
      } catch (err) {
        authViewState.error = err.message;
      }
    }
    renderAuthGate();
  }

  const hash = new URLSearchParams(location.hash.slice(1));
  if (hash.get("type") === "recovery" && hash.get("access_token")) {
    const token = hash.get("access_token");
    history.replaceState(null, "", location.pathname);
    const password = prompt("اكتب كلمة المرور الجديدة (6 أحرف على الأقل):");
    if (password) {
      call("/auth/v1/user", { method: "PUT", body: { password }, token })
        .then(() => showToast("تم تغيير كلمة المرور، سجّل الدخول بها الآن"))
        .catch((err) => alert(err.message));
    }
  }

  /* ---------- تعديلات الواجهة في الوضع المتصل ---------- */
  const baseCart = openCartModal;
  openCartModal = function () {
    runtime.checkoutCoinsUse = 0;
    baseCart();
    const range = document.querySelector('[data-input="checkout-coins"]');
    if (range) range.parentElement.remove();
    const card = document.querySelector('[data-form="store-checkout"] option[value^="بطاقة"]');
    if (card) card.remove();
  };

  // جلسة قديمة من الوضع المحلي لا تصلح هنا
  const old = session();
  if (old && !old.accessToken) setCurrentSession(null);
  if (WainiyyaDB.getActiveUser()) { pull(true); }
  else { wipeShared(); saveState(); renderAuthGate(); renderApp(); }

  window.wainiyyaSync = pull;
})();
