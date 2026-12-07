import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import {
  getFirestore, collection, onSnapshot,
  addDoc, updateDoc, deleteDoc, doc, serverTimestamp, deleteField,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

// ---------- 0. Check that Firebase keys are filled in ----------
const keysMissing =
  !window.firebaseConfig || String(window.firebaseConfig.apiKey).includes("PASTE");

if (keysMissing) {
  const b = document.getElementById("setupBanner");
  b.classList.remove("hidden");
  b.innerHTML = `<div class="box">
    <h1>Almost there</h1>
    <p>ScrapMap needs your <b>Firebase config</b> before it can run.<br><br>
    Open <code>config.js</code> and paste it in (the map itself needs no key).
    Ask Claude for the step-by-step if you're not sure.<br><br>
    Save the file and reload this page.</p>
  </div>`;
  throw new Error("ScrapMap: Firebase not configured yet (edit config.js).");
}

// ---------- 1. 4-digit code gate ----------
const PIN = String(window.APP_PIN || "");
startGate();

function startGate() {
  if (!PIN || localStorage.getItem("scrapmap_unlocked") === "1") {
    initApp();
    return;
  }
  const gate = document.getElementById("pinGate");
  const input = document.getElementById("pinInput");
  const err = document.getElementById("pinError");
  gate.classList.remove("hidden");
  setTimeout(() => input.focus(), 100);
  input.addEventListener("input", () => {
    err.classList.add("hidden");
    if (input.value.length < 4) return;
    if (input.value === PIN) {
      localStorage.setItem("scrapmap_unlocked", "1");
      gate.classList.add("hidden");
      initApp();
    } else {
      err.classList.remove("hidden");
      input.value = "";
    }
  });
}

// ---------- Everything below runs once unlocked ----------
function initApp() {
  // ----- Firebase -----
  const fbApp = initializeApp(window.firebaseConfig);
  const db = getFirestore(fbApp);
  const placesCol = collection(db, "places");

  // ----- Map (OpenStreetMap via Leaflet) -----
  const [startLng, startLat] = window.MAP_START.center;
  const map = L.map("map", { zoomControl: false }).setView([startLat, startLng], window.MAP_START.zoom);
  L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19,
    attribution: '&copy; OpenStreetMap contributors',
  }).addTo(map);
  L.control.zoom({ position: "bottomright" }).addTo(map);
  L.control.locate({
    position: "bottomright",
    flyTo: true,
    showPopup: false,
    locateOptions: { enableHighAccuracy: true },
  }).addTo(map);
  setTimeout(() => map.invalidateSize(), 200);

  // Address search (free Nominatim, no key)
  // Unified search: matches your saved companies first, falls back to OpenStreetMap.
  const osmGeocoder = L.Control.Geocoder.nominatim({
    geocodingQueryParams: { addressdetails: 1, "accept-language": "is" },
  });
  function searchLocal(query) {
    const q = (query || "").trim().toLowerCase();
    if (!q) return [];
    return places
      .filter((p) => typeof p.lat === "number" && typeof p.lng === "number")
      .filter((p) => (p.name || "").toLowerCase().includes(q) || (p.address || "").toLowerCase().includes(q))
      .slice(0, 6)
      .map((p) => ({
        name: (p.name || "(no name)") + (p.address ? " — " + shortAddress(p.address) : ""),
        center: L.latLng(p.lat, p.lng),
        bbox: L.latLngBounds([p.lat, p.lng], [p.lat, p.lng]),
        _localId: p.id,
      }));
  }
  const unifiedGeocoder = {
    geocode: function (query, cb, context) {
      const local = searchLocal(query);
      if (local.length) { cb.call(context, local); return; }
      osmGeocoder.geocode(query, cb, context);
    },
    suggest: function (query, cb, context) {
      cb.call(context, searchLocal(query));
    },
    reverse: function (latlng, scale, cb, context) {
      osmGeocoder.reverse(latlng, scale, cb, context);
    },
  };
  L.Control.geocoder({
    defaultMarkGeocode: false,
    collapsed: false,
    placeholder: "Search address or company…",
    position: "topleft",
    suggestMinLength: 1,
    geocoder: unifiedGeocoder,
  })
    .on("markgeocode", (e) => {
      const c = e.geocode.center;
      if (e.geocode._localId) {
        // saved company: zoom in and open its popup
        map.flyTo([c.lat, c.lng], 17);
        const mk = markers.get(e.geocode._localId);
        if (mk) setTimeout(() => mk.openPopup(), 350);
      } else {
        // new address from OpenStreetMap: open the add-place form
        map.flyTo([c.lat, c.lng], 16);
        openSheetForNew({ lng: c.lng, lat: c.lat, name: "", address: formatGeocode(e.geocode) });
      }
    })
    .addTo(map);

  // ----- State -----
  let places = [];
  const markers = new Map();   // id -> L.marker
  let tempMarker = null;
  let editId = null;
  let currentFilter = "all";

  const STATUS_LABEL = {
    spotta: "⚪ 1 · Spotta",
    kobbi: "🟤 2 · Senda á Kobba",
    progress: "🟣 3 · Spjalla",
    emailed: "🟡 4 · Senda tölvupóst",
    bidpost: "🟡 ⏳ Búið að senda (bíð eftir svari)",
    customer: "🟢 5 · Nýr kúnni",
    done: "🔴 Búið / ekki áhugi",
    samkeppni: "🟠 Samkeppni",
    fura: "🔵 Fura (okkar)",
    // legacy values kept so old pins still render correctly
    visit: "⚪ 1 · Spotta",
    hringras: "🟠 Samkeppni",
    malmar: "🟠 Samkeppni",
  };
  const MARKER_LETTER = { fura: "F" };

  // Samkeppni subcategories (which competitor a samkeppni pin belongs to)
  const COMPETITORS = {
    terra: "Terra",
    hringras: "Hringrás",
    malmar: "Málmar",
    gamafelag: "Íslenska Gámafélagið",
  };
  const SAMK_STATUSES = ["samkeppni", "hringras", "malmar"];
  // Resolve a place's competitors as an array of keys (a company can have several).
  // Supports: new `competitors` array, old single `competitor`, and legacy status.
  function competitorsOf(v) {
    if (!v) return [];
    if (Array.isArray(v.competitors)) return v.competitors.filter((c) => COMPETITORS[c]);
    if (v.competitor && COMPETITORS[v.competitor]) return [v.competitor];
    if (v.status === "hringras" || v.status === "malmar") return [v.status];
    return [];
  }
  // Free-text "Annað" competitor (one custom name per place).
  function competitorOtherOf(v) { return (v && typeof v.competitorOther === "string") ? v.competitorOther.trim() : ""; }
  function competitorNames(v) {
    const names = competitorsOf(v).map((c) => COMPETITORS[c]);
    const other = competitorOtherOf(v);
    if (other) names.push(other);
    return names;
  }
  // Read/write a set of competitor checkboxes by CSS selector.
  function readComps(selector) {
    return Array.from(document.querySelectorAll(selector)).filter((c) => c.checked).map((c) => c.value);
  }
  function writeComps(selector, arr) {
    const set = new Set(arr || []);
    document.querySelectorAll(selector).forEach((c) => { c.checked = set.has(c.value); });
  }
  // Wire an "Annað" checkbox to its free-text field: show the text box when ticked.
  function wireCompOther(boxId, textId) {
    const box = document.getElementById(boxId);
    const txt = document.getElementById(textId);
    if (!box || !txt) return;
    const sync = () => { txt.classList.toggle("hidden", !box.checked); if (box.checked) txt.focus(); };
    box.addEventListener("change", sync);
  }
  // Read the free-text "Annað" value (only counts when its box is ticked).
  function readCompOther(boxId, textId) {
    const box = document.getElementById(boxId);
    const txt = document.getElementById(textId);
    return (box && box.checked && txt) ? txt.value.trim() : "";
  }
  // Prefill the "Annað" box + text from a saved place.
  function writeCompOther(boxId, textId, other) {
    const box = document.getElementById(boxId);
    const txt = document.getElementById(textId);
    if (!box || !txt) return;
    const val = (other || "").trim();
    box.checked = !!val;
    txt.value = val;
    txt.classList.toggle("hidden", !val);
  }

  // OSM labels the capital area by formal municipality ("Hafnarfjarðarkaupstaður");
  // map the postcode to the everyday town name people actually use.
  const POSTCODE_TOWN = {
    "101": "Reykjavík", "102": "Reykjavík", "103": "Reykjavík", "104": "Reykjavík",
    "105": "Reykjavík", "107": "Reykjavík", "108": "Reykjavík", "109": "Reykjavík",
    "110": "Reykjavík", "111": "Reykjavík", "112": "Reykjavík", "113": "Reykjavík",
    "116": "Reykjavík", "121": "Reykjavík", "123": "Reykjavík", "124": "Reykjavík",
    "125": "Reykjavík", "127": "Reykjavík", "128": "Reykjavík", "129": "Reykjavík",
    "130": "Reykjavík", "132": "Reykjavík", "150": "Reykjavík", "155": "Reykjavík",
    "161": "Reykjavík",
    "170": "Seltjarnarnes", "172": "Seltjarnarnes",
    "200": "Kópavogur", "201": "Kópavogur", "202": "Kópavogur", "203": "Kópavogur",
    "206": "Kópavogur",
    "210": "Garðabær", "212": "Garðabær", "225": "Garðabær",
    "220": "Hafnarfjörður", "221": "Hafnarfjörður", "222": "Hafnarfjörður",
    "270": "Mosfellsbær", "271": "Mosfellsbær", "276": "Mosfellsbær",
    "230": "Reykjanesbær", "232": "Reykjanesbær", "233": "Reykjanesbær",
    "235": "Reykjanesbær", "260": "Reykjanesbær",
    "240": "Grindavík", "245": "Suðurnesjabær", "250": "Suðurnesjabær",
  };
  function townFor(post, fallback) {
    return (post && POSTCODE_TOWN[post]) || fallback || "";
  }

  // Build "Rauðhella 9, 221 Hafnarfjörður" from OSM's structured address fields.
  function formatGeocode(geocode) {
    const a = geocode.properties && geocode.properties.address;
    if (a) {
      const road = a.road || a.pedestrian || a.footway || a.path || a.residential || "";
      const num = a.house_number || "";
      const street = [road, num].filter(Boolean).join(" ");
      const post = a.postcode || "";
      const town = townFor(post, a.town || a.city || a.village || a.municipality || a.suburb || a.county || "");
      if (street) {
        const tail = [post, town].filter(Boolean).join(" ");
        return [street, tail].filter(Boolean).join(", ");
      }
    }
    return shortAddress(geocode.name || "");
  }

  // Trim an already-stored OSM string down to "Street 9, 221 Town" (idempotent on short ones).
  function shortAddress(full) {
    if (!full) return "";
    let parts = full.split(",").map((s) => s.trim()).filter(Boolean);
    parts = parts.filter((p) => !/^(ísland|iceland)$/i.test(p));
    if (parts.length <= 2) return parts.join(", ");
    const post = parts.find((p) => /^\d{3}$/.test(p)) || "";
    const named = parts.filter((p) => !/^\d{3}$/.test(p));
    let street;
    if (named.length && /^\d+[a-zA-Z]?$/.test(named[0])) {
      street = (named[1] ? named[1] + " " : "") + named[0];
    } else {
      street = named[0] || "";
    }
    const town = townFor(post, named.length >= 2 ? named[named.length - 2] : "");
    const tail = [post, town].filter(Boolean).join(" ");
    return [street, tail].filter(Boolean).join(", ");
  }

  // ----- DOM refs -----
  const sheet = document.getElementById("sheet");
  const sheetTitle = document.getElementById("sheetTitle");
  const fName = document.getElementById("f_name");
  const fAddress = document.getElementById("f_address");
  const fStatus = document.getElementById("f_status");
  const sheetCompetitorWrap = document.getElementById("sheetCompetitorWrap");
  // Show the competitor picker in the map sheet only when stage = Samkeppni.
  function syncSheetCompetitor() {
    if (sheetCompetitorWrap) sheetCompetitorWrap.classList.toggle("hidden", !SAMK_STATUSES.includes(fStatus.value));
  }
  fStatus.addEventListener("change", syncSheetCompetitor);
  wireCompOther("sheetCompOther", "sheetCompOtherText");
  const fNotes = document.getElementById("f_notes");
  const deleteBtn = document.getElementById("deleteBtn");
  const listPanel = document.getElementById("listPanel");
  const listItems = document.getElementById("listItems");
  const listSearch = document.getElementById("listSearch");
  const statusbar = document.getElementById("statusbar");

  // ----- Live data from Firestore -----
  onSnapshot(
    placesCol,
    (snap) => {
      places = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      renderMarkers();
      renderList();
      if (typeof renderCompanies === "function") renderCompanies();
      if (typeof renderFollowupBanner === "function") renderFollowupBanner();
      statusbar.textContent = `${places.length} place${places.length === 1 ? "" : "s"} · synced`;
    },
    (err) => {
      console.error("Firestore error:", err);
      statusbar.textContent = "⚠ sync error — check Firestore rules";
    }
  );

  // ----- Markers -----
  function makeIcon(status) {
    const size = status === "fura" ? 40 : 24;
    return L.divIcon({
      className: "",
      html: `<div class="marker ${status || "spotta"}">${MARKER_LETTER[status] || ""}</div>`,
      iconSize: [size, size],
      iconAnchor: [size / 2, size / 2],
      popupAnchor: [0, -(size / 2 + 2)],
    });
  }

  function renderMarkers() {
    for (const [id, mk] of markers) {
      const place = places.find((p) => p.id === id);
      if (!place || !passesFilter(place)) {
        map.removeLayer(mk);
        markers.delete(id);
      }
    }
    for (const p of places) {
      if (!passesFilter(p) || typeof p.lng !== "number" || typeof p.lat !== "number") continue;
      if (markers.has(p.id)) {
        const mk = markers.get(p.id);
        mk.setLatLng([p.lat, p.lng]);
        mk.setIcon(makeIcon(p.status));
        mk.setPopupContent(buildPopupEl(p));
        continue;
      }
      const mk = L.marker([p.lat, p.lng], { icon: makeIcon(p.status), draggable: true }).addTo(map);
      mk.bindPopup(buildPopupEl(p));
      mk.on("dragend", async () => {
        const ll = mk.getLatLng();
        try {
          await updateDoc(doc(db, "places", p.id), { lat: ll.lat, lng: ll.lng, updatedAt: serverTimestamp() });
        } catch (e) {
          alert("Could not move pin: " + e.message);
        }
      });
      markers.set(p.id, mk);
    }
  }

  function passesFilter(p) {
    if (currentFilter === "all") return true;
    if (currentFilter === "samkeppni") return p.status === "samkeppni" || p.status === "hringras" || p.status === "malmar";
    if (currentFilter === "spotta") return p.status === "spotta" || p.status === "visit";
    return p.status === currentFilter;
  }

  function buildPopupEl(p) {
    const wrap = document.createElement("div");
    wrap.innerHTML = `
      <div class="popup-name"></div>
      <div class="popup-status"></div>
      <div class="popup-notes"></div>
      <div class="popup-actions">
        <button class="popup-edit">Edit</button>
        <button class="popup-checklist">+ Checklist</button>
        <button class="popup-maps">🗺 Google Maps</button>
      </div>`;
    wrap.querySelector(".popup-name").textContent = p.name || "(no name)";
    const popupAddr = shortAddress(p.address);
    const popupComps = SAMK_STATUSES.includes(p.status) ? competitorNames(p) : [];
    wrap.querySelector(".popup-status").textContent =
      (STATUS_LABEL[p.status] || "") + (popupComps.length ? " · " + popupComps.join(", ") : "") + (popupAddr ? " · " + popupAddr : "");
    wrap.querySelector(".popup-notes").textContent = p.notes || "";
    const linkedPopup = buildLinkedNotesEl(p.name, "popup");
    if (linkedPopup) wrap.querySelector(".popup-actions").before(linkedPopup);
    wrap.querySelector(".popup-edit").addEventListener("click", () => {
      markers.get(p.id)?.closePopup();
      openSheetForEdit(p);
    });
    wrap.querySelector(".popup-checklist").addEventListener("click", () => {
      markers.get(p.id)?.closePopup();
      openChecklistFor(p);
    });
    wrap.querySelector(".popup-maps").addEventListener("click", () => {
      // Prefer name + saved address so Google finds the actual business;
      // fall back to the pin's exact coordinates if there's no text to search.
      const addr = shortAddress(p.address);
      const text = [p.name, addr].filter(Boolean).join(", ").trim();
      const query = text
        ? encodeURIComponent(text)
        : (typeof p.lat === "number" && typeof p.lng === "number" ? `${p.lat},${p.lng}` : "");
      if (!query) { alert("This pin has no address, name, or location yet."); return; }
      window.open(`https://www.google.com/maps/search/?api=1&query=${query}`, "_blank");
    });
    return wrap;
  }

  // Pre-fill the checklist from a map pin, then switch to the Checklist tab.
  function openChecklistFor(place) {
    // company = pin, so editing from the map opens the same unified form
    openCompanyForEdit({ ...place, company: place.name });
    setTimeout(() => checklistForm.contact.focus(), 100);
  }

  // ----- Bottom sheet -----
  function showTempMarker(lng, lat) {
    if (tempMarker) map.removeLayer(tempMarker);
    tempMarker = L.marker([lat, lng], {
      icon: L.divIcon({ className: "", html: '<div class="marker temp"></div>', iconSize: [24, 24], iconAnchor: [12, 12] }),
    }).addTo(map);
  }
  function clearTempMarker() {
    if (tempMarker) { map.removeLayer(tempMarker); tempMarker = null; }
  }

  function openSheetForNew({ lng, lat, name = "", address = "" }) {
    editId = null;
    sheetTitle.textContent = "New place";
    fName.value = name;
    fAddress.value = address;
    fStatus.value = "spotta";
    writeComps(".sheet-comp", []);
    writeCompOther("sheetCompOther", "sheetCompOtherText", "");
    syncSheetCompetitor();
    fNotes.value = "";
    deleteBtn.classList.add("hidden");
    sheet.dataset.lng = lng;
    sheet.dataset.lat = lat;
    showTempMarker(lng, lat);
    sheet.classList.remove("hidden");
    fName.focus();
  }

  function openSheetForEdit(p) {
    editId = p.id;
    sheetTitle.textContent = "Edit place";
    fName.value = p.name || "";
    fAddress.value = shortAddress(p.address || "");
    const legacyStatus = { visit: "spotta", hringras: "samkeppni", malmar: "samkeppni" };
    fStatus.value = legacyStatus[p.status] || p.status || "spotta";
    writeComps(".sheet-comp", competitorsOf(p));
    writeCompOther("sheetCompOther", "sheetCompOtherText", competitorOtherOf(p));
    syncSheetCompetitor();
    fNotes.value = p.notes || "";
    deleteBtn.classList.remove("hidden");
    sheet.dataset.lng = p.lng;
    sheet.dataset.lat = p.lat;
    sheet.classList.remove("hidden");
  }

  function closeSheet() {
    sheet.classList.add("hidden");
    clearTempMarker();
    editId = null;
  }

  document.getElementById("cancelBtn").addEventListener("click", closeSheet);

  document.getElementById("saveBtn").addEventListener("click", async () => {
    const data = {
      name: fName.value.trim() || fAddress.value.trim() || "Untitled",
      address: fAddress.value.trim(),
      status: fStatus.value,
      competitors: SAMK_STATUSES.includes(fStatus.value) ? readComps(".sheet-comp") : [],
      competitorOther: SAMK_STATUSES.includes(fStatus.value) ? readCompOther("sheetCompOther", "sheetCompOtherText") : "",
      notes: fNotes.value.trim(),
      lng: Number(sheet.dataset.lng),
      lat: Number(sheet.dataset.lat),
      updatedAt: serverTimestamp(),
    };
    try {
      if (editId) {
        const old = places.find((p) => p.id === editId);
        await updateDoc(doc(db, "places", editId), data);
        if (old && old.status !== data.status) {
          const gotCustomer = data.status === "customer" && old.status !== "customer";
          logActivity(`🎯 ${data.name}: staða ${STATUS_LABEL[old.status] || old.status} → ${STATUS_LABEL[data.status] || data.status}`, gotCustomer ? "new_customer" : null);
        } else {
          logActivity(`✏️ Uppfærði nál: ${data.name} (staða: ${STATUS_LABEL[data.status] || data.status})`);
        }
      } else {
        await addDoc(placesCol, { ...data, createdAt: serverTimestamp() });
        logActivity(`➕ Ný nál: ${data.name} — ${STATUS_LABEL[data.status] || data.status}`, data.status === "customer" ? "new_customer" : null);
      }
      closeSheet();
    } catch (e) {
      alert("Could not save: " + e.message);
    }
  });

  deleteBtn.addEventListener("click", async () => {
    if (!editId) return;
    if (!confirm("Delete this place?")) return;
    try {
      const old = places.find((p) => p.id === editId);
      await deleteDoc(doc(db, "places", editId));
      logActivity(`🗑️ Eyddi nál: ${old ? old.name : ""}`);
      closeSheet();
    } catch (e) {
      alert("Could not delete: " + e.message);
    }
  });

  // ----- Add by tapping the map -----
  map.on("click", (e) => {
    if (!sheet.classList.contains("hidden")) return;
    openSheetForNew({ lng: e.latlng.lng, lat: e.latlng.lat });
  });

  // ----- Show all pins -----
  function fitAllPins() {
    document.querySelectorAll(".chip").forEach((c) => c.classList.remove("active"));
    document.querySelector('.chip[data-filter="all"]').classList.add("active");
    currentFilter = "all";
    renderMarkers();
    const pts = places
      .filter((p) => typeof p.lat === "number" && typeof p.lng === "number")
      .map((p) => [p.lat, p.lng]);
    if (!pts.length) return;
    if (pts.length === 1) { map.setView(pts[0], 15); return; }
    map.fitBounds(L.latLngBounds(pts), { padding: [50, 50], maxZoom: 16 });
  }
  document.getElementById("fitBtn").addEventListener("click", fitAllPins);

  // ----- List panel -----
  document.getElementById("listBtn").addEventListener("click", () => {
    listPanel.classList.remove("hidden");
    renderList();
  });
  document.getElementById("listClose").addEventListener("click", () =>
    listPanel.classList.add("hidden")
  );
  listSearch.addEventListener("input", renderList);

  function renderList() {
    const q = listSearch.value.trim().toLowerCase();
    const rows = places
      .filter(passesFilter)
      .filter((p) => !q || (p.name || "").toLowerCase().includes(q) || (p.address || "").toLowerCase().includes(q))
      .sort((a, b) => (a.name || "").localeCompare(b.name || ""));

    listItems.innerHTML = "";
    if (!rows.length) {
      listItems.innerHTML = `<p style="color:var(--muted);padding:12px">No places yet. Search an address or tap the map to add one.</p>`;
      return;
    }
    for (const p of rows) {
      const row = document.createElement("div");
      row.className = "list-row";
      row.innerHTML = `
        <span class="dot ${p.status || "spotta"}"></span>
        <div class="meta">
          <div class="name"></div>
          <div class="sub"></div>
        </div>`;
      row.querySelector(".name").textContent = p.name || "(no name)";
      const rowAddr = shortAddress(p.address);
      const rowComps = SAMK_STATUSES.includes(p.status) ? competitorNames(p) : [];
      row.querySelector(".sub").textContent =
        (STATUS_LABEL[p.status] || "") + (rowComps.length ? " · " + rowComps.join(", ") : "") + (rowAddr ? " · " + rowAddr : "");
      row.addEventListener("click", () => {
        listPanel.classList.add("hidden");
        map.flyTo([p.lat, p.lng], 16);
        markers.get(p.id)?.openPopup();
      });
      listItems.appendChild(row);
    }
  }

  // ----- Legend filter chips -----
  document.querySelectorAll(".chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      document.querySelectorAll(".chip").forEach((c) => c.classList.remove("active"));
      chip.classList.add("active");
      currentFilter = chip.dataset.filter;
      renderMarkers();
      renderList();
    });
  });
  document.querySelector('.chip[data-filter="all"]').classList.add("active");

  // ============================================================
  // Tab switching (Map / Checklist / Companies)
  // ============================================================
  function showView(name) {
    document.querySelectorAll(".view").forEach((v) => v.classList.add("hidden"));
    const target = document.getElementById(name + "View");
    if (target) target.classList.remove("hidden");
    // the checklist form is reached via the (+) in Companies, so keep that tab lit
    const activeTab = name === "checklist" ? "companies" : name;
    document.querySelectorAll(".tab").forEach((t) => {
      t.classList.toggle("active", t.dataset.view === activeTab);
    });
    if (name === "map") setTimeout(() => map.invalidateSize(), 50);
    if (name === "saga") renderSaga();
  }
  document.querySelectorAll(".tab").forEach((tab) => {
    tab.addEventListener("click", () => showView(tab.dataset.view));
  });

  function todayISO() {
    const d = new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }

  // ============================================================
  // PARTS 2 & 3 — Visits collection (checklist data)
  // ============================================================
  const visitsCol = collection(db, "visits");
  let visits = [];
  let companiesSort = "newest";
  let companiesFilter = "all";
  let competitorFilter = "all"; // active subcategory under Samkeppni

  // Companies is a list-view of the SAME map pins (single source of truth).
  function companyRows() {
    return places.map((p) => ({ ...p, company: p.name }));
  }

  // Fura HQ for "nearest" sort. Falls back to hardcoded Hringhella 3 coords
  // if the Fura map pin is missing.
  function getFuraCoords() {
    const fura = places.find(
      (p) => p.status === "fura" && typeof p.lat === "number" && typeof p.lng === "number"
    );
    if (fura) return { lat: fura.lat, lng: fura.lng };
    return { lat: 64.0443643, lng: -21.9972741 };
  }

  function distanceKm(lat1, lng1, lat2, lng2) {
    const R = 6371;
    const dLat = ((lat2 - lat1) * Math.PI) / 180;
    const dLng = ((lng2 - lng1) * Math.PI) / 180;
    const a =
      Math.sin(dLat / 2) ** 2 +
      Math.cos((lat1 * Math.PI) / 180) *
        Math.cos((lat2 * Math.PI) / 180) *
        Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(a));
  }

  // Match a visit's company to a map pin (handles "ehf." and case differences).
  function findPlaceByCompany(companyName) {
    if (!companyName) return null;
    const norm = (s) => (s || "").toLowerCase().trim().replace(/\s*ehf\.?$/i, "").trim();
    const needle = norm(companyName);
    if (!needle) return null;
    let fuzzy = null;
    for (const p of places) {
      const pname = norm(p.name);
      if (!pname) continue;
      if (pname === needle) return p;
      if (!fuzzy && (pname.includes(needle) || needle.includes(pname))) fuzzy = p;
    }
    return fuzzy;
  }

  function findPlaceCoords(companyName) {
    const p = findPlaceByCompany(companyName);
    if (p && typeof p.lat === "number" && typeof p.lng === "number") {
      return { lat: p.lat, lng: p.lng };
    }
    return null;
  }

  function sortVisits(rows) {
    const sorted = [...rows];
    if (companiesSort === "alpha") {
      return sorted.sort((a, b) =>
        (a.company || "").localeCompare(b.company || "", "is")
      );
    }
    if (companiesSort === "distance") {
      const fura = getFuraCoords();
      return sorted
        .map((v) => {
          const c = findPlaceCoords(v.company);
          const dist = c ? distanceKm(fura.lat, fura.lng, c.lat, c.lng) : Infinity;
          return { v, dist };
        })
        .sort((a, b) => a.dist - b.dist)
        .map((x) => x.v);
    }
    // "newest": createdAt DESC, fallback visitDate DESC, then company A–Ö
    return sorted.sort((a, b) => {
      const aT = a.createdAt && a.createdAt.toMillis ? a.createdAt.toMillis() : 0;
      const bT = b.createdAt && b.createdAt.toMillis ? b.createdAt.toMillis() : 0;
      if (aT !== bT) return bT - aT;
      const dCmp = (b.visitDate || "").localeCompare(a.visitDate || "");
      if (dCmp !== 0) return dCmp;
      return (a.company || "").localeCompare(b.company || "", "is");
    });
  }

  onSnapshot(
    visitsCol,
    (snap) => {
      visits = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      renderCompanies();
    },
    (err) => {
      console.error("Visits sync error:", err);
    }
  );

  // ----- Checklist form -----
  const checklistForm = document.getElementById("checklistForm");
  const checklistMsg = document.getElementById("checklistMsg");

  // Autocomplete: suggest map pins while typing the Fyrirtæki field
  const companyInput = checklistForm.querySelector('input[name="company"]');
  const addressInput = checklistForm.querySelector('input[name="address"]');
  const suggestionsBox = document.getElementById("companySuggestions");

  function renderCompanySuggestions(query) {
    const q = (query || "").trim();
    if (!q) {
      suggestionsBox.classList.add("hidden");
      suggestionsBox.innerHTML = "";
      return;
    }
    const norm = (s) => (s || "").toLowerCase().replace(/\s*ehf\.?$/i, "").trim();
    const needle = norm(q);
    const matches = places
      .filter((p) => {
        const pname = norm(p.name);
        return pname && (pname.includes(needle) || needle.includes(pname));
      })
      .slice(0, 6);
    if (!matches.length) {
      suggestionsBox.classList.add("hidden");
      suggestionsBox.innerHTML = "";
      return;
    }
    suggestionsBox.innerHTML = "";
    for (const p of matches) {
      const item = document.createElement("div");
      item.className = "suggestion-item";
      const name = document.createElement("div");
      name.className = "name";
      name.textContent = p.name || "(no name)";
      item.appendChild(name);
      const shortAddr = p.address ? shortAddress(p.address) : "";
      if (shortAddr) {
        const sub = document.createElement("div");
        sub.className = "sub";
        sub.textContent = shortAddr;
        item.appendChild(sub);
      }
      // mousedown fires before the input's blur, so the fill happens before the dropdown hides
      item.addEventListener("mousedown", (e) => {
        e.preventDefault();
        companyInput.value = p.name || "";
        if (shortAddr) addressInput.value = shortAddr;
        suggestionsBox.classList.add("hidden");
      });
      suggestionsBox.appendChild(item);
    }
    suggestionsBox.classList.remove("hidden");
  }

  companyInput.addEventListener("input", (e) => renderCompanySuggestions(e.target.value));
  companyInput.addEventListener("focus", (e) => renderCompanySuggestions(e.target.value));
  companyInput.addEventListener("blur", () => {
    setTimeout(() => suggestionsBox.classList.add("hidden"), 180);
  });

  // ----- Location capture for the new-company form -----
  const clStatusSel = document.getElementById("cl_status");
  const clCompetitorWrap = document.getElementById("clCompetitorWrap");
  // Show the "which competitor" picker only when the stage is Samkeppni.
  function syncCompetitorField() {
    const isSamk = SAMK_STATUSES.includes(clStatusSel.value);
    if (clCompetitorWrap) clCompetitorWrap.classList.toggle("hidden", !isSamk);
  }
  clStatusSel.addEventListener("change", syncCompetitorField);
  wireCompOther("clCompOther", "clCompOtherText");

  // ----- Per-company material prices (kr/kg we offered / agreed) -----
  const clPrices = document.getElementById("clPrices");
  const clPriceAdd = document.getElementById("clPriceAdd");
  const clPriceNewName = document.getElementById("clPriceNewName");
  // Read a place's prices as an array of {mat, price} (tolerant of array or map).
  function pricesOf(v) {
    if (!v || !v.prices) return [];
    if (Array.isArray(v.prices)) return v.prices.filter((x) => x && x.mat);
    if (typeof v.prices === "object") return Object.entries(v.prices).map(([mat, price]) => ({ mat, price }));
    return [];
  }
  // Every material we know: the default price table + anything ever saved on a place.
  // This is what lets a brand-new material show up as an option for other companies.
  function knownMaterials() {
    const set = new Set(Object.keys(PRICE_TABLE));
    for (const p of places) {
      pricesOf(p).forEach((x) => set.add(x.mat));
      (p.materials || []).forEach((m) => set.add(m));
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b, "is"));
  }
  function priceRowMaterials() {
    return Array.from(clPrices.querySelectorAll(".price-row")).map((r) => r.dataset.mat);
  }
  function addPriceRow(mat, price) {
    mat = (mat || "").trim();
    if (!mat || priceRowMaterials().includes(mat)) return;
    const row = document.createElement("div");
    row.className = "price-row";
    row.dataset.mat = mat;
    const name = document.createElement("span");
    name.className = "price-mat";
    name.textContent = mat;
    const input = document.createElement("input");
    input.type = "number";
    input.className = "price-val";
    input.min = "0";
    input.step = "1";
    const def = PRICE_TABLE[mat];
    input.placeholder = (def && def.price != null) ? `sjálfg. ${def.price}` : "kr/kg";
    if (price != null && price !== "") input.value = price;
    const unit = document.createElement("span");
    unit.className = "price-unit";
    unit.textContent = "kr/kg";
    const rm = document.createElement("button");
    rm.type = "button";
    rm.className = "price-rm";
    rm.textContent = "×";
    rm.title = "Fjarlægja";
    rm.addEventListener("click", () => { row.remove(); refreshPriceAddOptions(); });
    row.append(name, input, unit, rm);
    clPrices.appendChild(row);
    refreshPriceAddOptions();
  }
  function refreshPriceAddOptions() {
    const used = new Set(priceRowMaterials());
    clPriceAdd.innerHTML = "";
    const head = document.createElement("option");
    head.value = ""; head.textContent = "＋ Bæta við efni…";
    clPriceAdd.appendChild(head);
    knownMaterials().filter((m) => !used.has(m)).forEach((m) => {
      const o = document.createElement("option");
      o.value = m; o.textContent = m;
      clPriceAdd.appendChild(o);
    });
    const newO = document.createElement("option");
    newO.value = "__new__"; newO.textContent = "➕ Nýtt efni…";
    clPriceAdd.appendChild(newO);
  }
  clPriceAdd.addEventListener("change", () => {
    const val = clPriceAdd.value;
    clPriceAdd.value = "";
    if (!val) return;
    if (val === "__new__") {
      clPriceNewName.classList.remove("hidden");
      clPriceNewName.focus();
      return;
    }
    addPriceRow(val, "");
  });
  function commitNewMaterial() {
    const name = clPriceNewName.value.trim();
    clPriceNewName.value = "";
    clPriceNewName.classList.add("hidden");
    if (name) addPriceRow(name, "");
  }
  clPriceNewName.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); commitNewMaterial(); }
    else if (e.key === "Escape") { clPriceNewName.value = ""; clPriceNewName.classList.add("hidden"); }
  });
  clPriceNewName.addEventListener("blur", commitNewMaterial);
  // Fill the rows from a place (default: one empty Járn row for new companies).
  function setPriceRows(v) {
    clPrices.innerHTML = "";
    const rows = pricesOf(v);
    if (rows.length) rows.forEach((x) => addPriceRow(x.mat, x.price));
    else addPriceRow("Járn", "");
    refreshPriceAddOptions();
  }
  // Read the rows into an array of {mat, price}, skipping blanks.
  function readPriceRows() {
    const out = [];
    Array.from(clPrices.querySelectorAll(".price-row")).forEach((r) => {
      const mat = r.dataset.mat;
      const raw = r.querySelector(".price-val").value.trim();
      if (mat && raw !== "") out.push({ mat, price: Number(raw) });
    });
    return out;
  }

  const clLocStatus = document.getElementById("clLocStatus");
  let clLat = null, clLng = null;
  let clPlaceId = null; // set when the form was opened from an existing pin
  let clVisitId = null; // set when editing an existing company (visit)
  const checklistTitle = document.getElementById("checklistTitle");

  function setChecklistMaterials(list) {
    const chosen = new Set(list || []);
    checklistForm.querySelectorAll('input[name="materials"]').forEach((c) => {
      c.checked = chosen.has(c.value);
    });
  }

  function setClLocation(lat, lng, label) {
    clLat = lat; clLng = lng;
    clLocStatus.textContent = "📍 Staðsetning sett" + (label ? " · " + label : "");
    clLocStatus.className = "loc-status ok";
  }
  function clearClLocation() {
    clLat = clLng = null;
    clLocStatus.textContent = "⚠ Engin staðsetning enn — skrifaðu heimilisfang eða notaðu GPS.";
    clLocStatus.className = "loc-status";
  }

  document.getElementById("clFindAddr").addEventListener("click", () => {
    const q = addressInput.value.trim() || companyInput.value.trim();
    if (!q) { clLocStatus.textContent = "Skrifaðu heimilisfang fyrst."; clLocStatus.className = "loc-status err"; return; }
    clLocStatus.textContent = "Leita…"; clLocStatus.className = "loc-status";
    osmGeocoder.geocode(q, (results) => {
      if (results && results.length) {
        const r = results[0];
        setClLocation(r.center.lat, r.center.lng, formatGeocode(r));
        if (!addressInput.value.trim()) addressInput.value = shortAddress(formatGeocode(r));
      } else {
        clLocStatus.textContent = "Fann ekki heimilisfang — prófaðu GPS eða nákvæmara heimilisfang.";
        clLocStatus.className = "loc-status err";
      }
    });
  });

  document.getElementById("clUseGps").addEventListener("click", () => {
    if (!navigator.geolocation) { clLocStatus.textContent = "GPS ekki í boði á þessu tæki."; clLocStatus.className = "loc-status err"; return; }
    clLocStatus.textContent = "Sæki GPS…"; clLocStatus.className = "loc-status";
    navigator.geolocation.getCurrentPosition(
      (pos) => setClLocation(pos.coords.latitude, pos.coords.longitude, "GPS"),
      (err) => { clLocStatus.textContent = "Náði ekki GPS: " + err.message; clLocStatus.className = "loc-status err"; },
      { enableHighAccuracy: true, timeout: 10000 }
    );
  });

  // Open the new-company form from the (+) in Companies
  function openNewCompanyForm() {
    checklistForm.reset();
    clearClLocation();
    clPlaceId = null;
    clVisitId = null;
    clStatusSel.value = "spotta";
    writeComps(".cl-comp", []);
    writeCompOther("clCompOther", "clCompOtherText", "");
    syncCompetitorField();
    setPriceRows(null);
    checklistForm.visitDate.value = todayISO();
    if (checklistTitle) checklistTitle.textContent = "Nýtt fyrirtæki";
    setChecklistLinkedNotes("");
    checklistMsg.classList.add("hidden");
    showView("checklist");
    setTimeout(() => companyInput.focus(), 50);
  }
  document.getElementById("addCompanyBtn").addEventListener("click", openNewCompanyForm);
  // While filling a new company, keep the linked diary-note list in sync with the typed name
  companyInput.addEventListener("input", () => {
    if (typeof refreshChecklistNotesList === "function") refreshChecklistNotesList();
  });

  // Reopen an existing company to edit its info + change its stage
  function openCompanyForEdit(v) {
    const f = checklistForm;
    f.reset();
    clPlaceId = v.id || null;
    clVisitId = null;
    f.company.value = v.company || v.name || "";
    f.address.value = shortAddress(v.address || "");
    f.contact.value = v.contact || "";
    f.email.value = emailsOf(v).join(", ");
    f.visitDate.value = v.visitDate || todayISO();
    f.notes.value = v.notes || "";
    setChecklistMaterials(v.materials);
    f.hasForklift.checked = !!v.hasForklift;
    const legacyMap = { visit: "spotta", hringras: "samkeppni", malmar: "samkeppni" };
    if (typeof v.lat === "number" && typeof v.lng === "number") {
      setClLocation(v.lat, v.lng, shortAddress(v.address) || "núverandi nál");
    } else {
      clearClLocation();
    }
    clStatusSel.value = legacyMap[v.status] || v.status || "spotta";
    writeComps(".cl-comp", competitorsOf(v));
    writeCompOther("clCompOther", "clCompOtherText", competitorOtherOf(v));
    syncCompetitorField();
    setPriceRows(v);
    if (checklistTitle) checklistTitle.textContent = "Sjá nánar";
    setChecklistLinkedNotes(v.company || v.name);
    suggestionsBox.classList.add("hidden");
    checklistMsg.classList.add("hidden");
    showView("checklist");
  }
  document.getElementById("checklistBack").addEventListener("click", () => showView("companies"));

  checklistForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = e.target;
    if (clLat == null || clLng == null) {
      checklistMsg.textContent = "Þú verður að setja staðsetningu (heimilisfang eða GPS) áður en þú vistar.";
      checklistMsg.className = "error";
      checklistMsg.classList.remove("hidden");
      return;
    }
    const materials = [...f.querySelectorAll('input[name="materials"]:checked')].map((c) => c.value);
    const company = f.company.value.trim();
    const address = f.address.value.trim();
    const notes = f.notes.value.trim();
    const emails = parseEmails(f.email.value);
    const email = emails[0] || ""; // keep primary in legacy field for back-compat
    const contact = f.contact.value.trim();
    const status = clStatusSel.value || "spotta";
    const competitors = SAMK_STATUSES.includes(status) ? readComps(".cl-comp") : [];
    const competitorOther = SAMK_STATUSES.includes(status) ? readCompOther("clCompOther", "clCompOtherText") : "";
    const visitDate = f.visitDate.value || todayISO();
    const prices = readPriceRows();
    const wasEdit = !!clPlaceId;
    const oldPlace = clPlaceId ? places.find((p) => p.id === clPlaceId) : null;
    // one entity: the map pin holds everything (company = pin)
    const placeData = {
      name: company || address || "Untitled",
      address, status, notes, email, emails, contact, materials, visitDate, competitors, competitorOther, prices,
      hasForklift: f.hasForklift.checked,
      lat: clLat, lng: clLng,
      updatedAt: serverTimestamp(),
    };
    try {
      if (clPlaceId) {
        await updateDoc(doc(db, "places", clPlaceId), placeData);
      } else {
        await addDoc(placesCol, { ...placeData, createdAt: serverTimestamp() });
      }
      const stageLabel = STATUS_LABEL[status] || status;
      const gotCustomer = status === "customer" && (!wasEdit || (oldPlace && oldPlace.status !== "customer"));
      if (wasEdit) {
        const ch = [];
        if (oldPlace && oldPlace.status !== status) ch.push(`staða ${STATUS_LABEL[oldPlace.status] || oldPlace.status} → ${stageLabel}`);
        if (oldPlace && (oldPlace.notes || "") !== notes) ch.push("athugasemdir");
        if (oldPlace && emailsOf(oldPlace).join(",") !== emails.join(",")) ch.push("email");
        if (oldPlace && (oldPlace.contact || "") !== contact) ch.push("tengilið");
        if (oldPlace && (oldPlace.visitDate || "") !== visitDate) ch.push(`📅 dagsetning → ${formatDate(visitDate)}`);
        {
          const oldP = pricesOf(oldPlace).map((x) => `${x.mat}:${x.price}`).sort().join(",");
          const newP = prices.map((x) => `${x.mat}:${x.price}`).sort().join(",");
          if (oldPlace && oldP !== newP) ch.push(`💰 verð (${prices.map((x) => `${x.mat} ${x.price}`).join(", ") || "hreinsað"})`);
        }
        if (oldPlace && (competitorsOf(oldPlace).slice().sort().join(",") !== competitors.slice().sort().join(",") || competitorOtherOf(oldPlace) !== competitorOther)) {
          const names = competitors.map((c) => COMPETITORS[c]);
          if (competitorOther) names.push(competitorOther);
          ch.push(`samkeppni → ${names.join(", ") || "ótilgreint"}`);
        }
        logActivity(`✏️ ${company || "fyrirtæki"} — ${ch.length ? ch.join(", ") : "uppfært"} (staða: ${stageLabel})`, gotCustomer ? "new_customer" : null);
      } else {
        logActivity(`➕ Nýtt fyrirtæki: ${company || address || "án nafns"} — ${stageLabel}`, gotCustomer ? "new_customer" : null);
      }
      checklistMsg.textContent = wasEdit ? "✓ Uppfært." : "✓ Vistað — komið á kortið og í Fyrirtæki.";
      checklistMsg.className = "success";
      checklistMsg.classList.remove("hidden");
      f.reset();
      clearClLocation();
      clPlaceId = null;
      clVisitId = null;
      clStatusSel.value = "spotta";
      writeComps(".cl-comp", []);
      writeCompOther("clCompOther", "clCompOtherText", "");
      syncCompetitorField();
      setPriceRows(null);
      if (checklistTitle) checklistTitle.textContent = "Nýtt fyrirtæki";
      setTimeout(() => { checklistMsg.classList.add("hidden"); showView("companies"); }, 1200);
    } catch (err) {
      checklistMsg.textContent = "Tókst ekki að vista: " + err.message;
      checklistMsg.className = "error";
      checklistMsg.classList.remove("hidden");
    }
  });

  document.getElementById("checklistReset").addEventListener("click", () => {
    checklistForm.reset();
    clearClLocation();
    clPlaceId = null;
    clVisitId = null;
    clStatusSel.value = "spotta";
    writeComps(".cl-comp", []);
    writeCompOther("clCompOther", "clCompOtherText", "");
    syncCompetitorField();
    setPriceRows(null);
    checklistForm.visitDate.value = todayISO();
    if (checklistTitle) checklistTitle.textContent = "Nýtt fyrirtæki";
    setChecklistLinkedNotes("");
    checklistMsg.classList.add("hidden");
  });

  // ----- Companies (Part 3) -----
  const companiesList = document.getElementById("companiesList");
  const companiesEmpty = document.getElementById("companiesEmpty");
  const companiesSearch = document.getElementById("companiesSearch");
  companiesSearch.addEventListener("input", renderCompanies);
  document.querySelectorAll(".sort-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".sort-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      companiesSort = btn.dataset.sort;
      renderCompanies();
    });
  });
  document.querySelectorAll(".cfilter").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".cfilter").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      companiesFilter = btn.dataset.cfilter;
      // Reveal the Samkeppni subcategory row only when that filter is active
      const sub = document.getElementById("samkeppniSub");
      if (sub) sub.classList.toggle("hidden", companiesFilter !== "samkeppni");
      if (companiesFilter !== "samkeppni") {
        competitorFilter = "all";
        document.querySelectorAll(".csub").forEach((b) => b.classList.toggle("active", b.dataset.csub === "all"));
      }
      renderCompanies();
    });
  });
  document.querySelectorAll(".csub").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".csub").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      competitorFilter = btn.dataset.csub;
      renderCompanies();
    });
  });

  function renderCompanies() {
    const q = companiesSearch.value.trim().toLowerCase();
    const filtered = companyRows().filter((v) => {
      if (companiesFilter === "followup") {
        if (followupDays(v) == null) return false;
      } else if (companiesFilter !== "all") {
        if (companiesFilter === "samkeppni") {
          if (!["samkeppni", "hringras", "malmar"].includes(v.status)) return false;
          if (competitorFilter !== "all" && !competitorsOf(v).includes(competitorFilter)) return false;
        } else if (companiesFilter === "spotta") {
          if (!["spotta", "visit"].includes(v.status)) return false;
        } else if (v.status !== companiesFilter) return false;
      }
      if (!q) return true;
      const hay = [v.company, v.contact, emailsOf(v).join(" "), v.address, v.priorities, v.notes, (v.materials || []).join(" ")]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      return hay.includes(q);
    });
    const rows = sortVisits(filtered);

    companiesList.innerHTML = "";
    if (!rows.length) {
      companiesEmpty.classList.remove("hidden");
      return;
    }
    companiesEmpty.classList.add("hidden");
    for (const v of rows) {
      companiesList.appendChild(buildCompanyCard(v));
    }
  }

  function buildCompanyCard(v) {
    const card = document.createElement("div");
    card.className = "company-card";

    const h3 = document.createElement("h3");
    h3.textContent = v.company || "(no name)";
    card.appendChild(h3);

    const stage = document.createElement("div");
    stage.className = "company-stage";
    stage.textContent = STATUS_LABEL[v.status] || v.status || "";
    const comps = competitorNames(v);
    if (comps.length && SAMK_STATUSES.includes(v.status)) stage.textContent += " · " + comps.join(", ");
    if (stage.textContent) card.appendChild(stage);

    const meta = document.createElement("div");
    meta.className = "meta";
    const metaBits = [];
    if (v.contact) metaBits.push(v.contact);
    const cardEmails = emailsOf(v);
    if (cardEmails.length) metaBits.push(cardEmails.join(", "));
    meta.textContent = metaBits.join(" · ");
    if (metaBits.length) card.appendChild(meta);

    const row = document.createElement("div");
    row.className = "row-line";
    if (v.address) {
      const s = document.createElement("span");
      s.innerHTML = "📍 ";
      const b = document.createElement("b");
      b.textContent = shortAddress(v.address);
      s.appendChild(b);
      row.appendChild(s);
    }
    if (v.visitDate) {
      const s = document.createElement("span");
      s.textContent = "📅 " + formatDate(v.visitDate);
      row.appendChild(s);
    }
    if (v.hasForklift) {
      const s = document.createElement("span");
      s.className = "forklift-mini";
      s.title = "Lyftari á staðnum";
      s.textContent = "🚜";
      row.appendChild(s);
    }
    if (row.childNodes.length) card.appendChild(row);

    if ((v.materials || []).length) {
      const mats = document.createElement("div");
      mats.className = "materials";
      for (const m of v.materials) {
        const chip = document.createElement("span");
        chip.className = "mat-chip";
        chip.textContent = m;
        mats.appendChild(chip);
      }
      card.appendChild(mats);
    }

    // Prices we offered/agreed — show them, or flag when they're missing.
    const priceRows = pricesOf(v);
    if (priceRows.length) {
      const pr = document.createElement("div");
      pr.className = "price-chips";
      for (const x of priceRows) {
        const chip = document.createElement("span");
        chip.className = "price-chip";
        chip.textContent = `${x.mat}: ${x.price} kr`;
        pr.appendChild(chip);
      }
      card.appendChild(pr);
    } else if ((v.materials || []).length) {
      const warn = document.createElement("div");
      warn.className = "price-missing";
      warn.textContent = "⚠️ Verð vantar";
      warn.title = "Engin verð skráð fyrir þetta fyrirtæki";
      card.appendChild(warn);
    }

    if (v.priorities) {
      const p = document.createElement("div");
      p.className = "priorities";
      p.textContent = v.priorities;
      card.appendChild(p);
    }

    if (v.notes) {
      const n = document.createElement("div");
      n.className = "notes";
      n.textContent = v.notes;
      card.appendChild(n);
    }

    const linked = buildLinkedNotesEl(v.company || v.name);
    if (linked) card.appendChild(linked);

    const actions = document.createElement("div");
    actions.className = "actions";

    const editBtn = document.createElement("button");
    editBtn.className = "btn primary";
    editBtn.textContent = "Sjá nánar";
    editBtn.addEventListener("click", () => openCompanyForEdit(v));
    actions.appendChild(editBtn);

    const composeBtn = document.createElement("button");
    composeBtn.className = "btn ghost";
    composeBtn.textContent = "Compose email";
    composeBtn.addEventListener("click", () => composeEmail(v));
    actions.appendChild(composeBtn);

    if (!v.emailSentAt) {
      const markBtn = document.createElement("button");
      markBtn.className = "btn primary";
      markBtn.textContent = "Mark as sent";
      markBtn.addEventListener("click", () => markAsSent(v));
      actions.appendChild(markBtn);
    } else {
      const od = followupDays(v);
      const tag = document.createElement("span");
      tag.className = "sent-tag";
      if (od != null) {
        tag.classList.add("overdue");
        tag.textContent = `⏰ ${od} dagar síðan sent (${formatDate(v.emailSentAt)}) — fylgja eftir`;
      } else {
        tag.textContent = "✉ Sent " + formatDate(v.emailSentAt);
      }
      actions.appendChild(tag);

      // Per-company follow-up reminder controls (only for the "waiting for reply" stage)
      if (v.status === "bidpost") {
        if (od != null) {
          const snooze = document.createElement("button");
          snooze.className = "btn ghost small";
          snooze.textContent = "⏰ Fresta";
          snooze.title = "Velja nýja dagsetningu fyrir áminninguna";
          snooze.addEventListener("click", () => openSnoozeMenu(snooze, v));
          actions.appendChild(snooze);

          const off = document.createElement("button");
          off.className = "btn ghost small";
          off.textContent = "🔕 Slökkva";
          off.title = "Hætta að minna á þetta fyrirtæki";
          off.addEventListener("click", () => setFollowup(v, { followupOff: true, followupSnoozeUntil: deleteField() }));
          actions.appendChild(off);
        } else if (v.followupOff) {
          const note = document.createElement("span");
          note.className = "followup-note";
          note.textContent = "🔕 Áminning slökkt";
          actions.appendChild(note);
          const on = document.createElement("button");
          on.className = "btn ghost small";
          on.textContent = "Kveikja aftur";
          on.addEventListener("click", () => setFollowup(v, { followupOff: deleteField(), followupSnoozeUntil: deleteField() }));
          actions.appendChild(on);
        } else if (isSnoozed(v)) {
          const note = document.createElement("span");
          note.className = "followup-note";
          note.textContent = "⏰ Minnt aftur " + formatDate(new Date(v.followupSnoozeUntil));
          actions.appendChild(note);
          const on = document.createElement("button");
          on.className = "btn ghost small";
          on.textContent = "Núllstilla";
          on.title = "Minna strax (fjarlægja frestun)";
          on.addEventListener("click", () => setFollowup(v, { followupSnoozeUntil: deleteField(), followupOff: deleteField() }));
          actions.appendChild(on);
        }
      }

      const unmarkBtn = document.createElement("button");
      unmarkBtn.className = "btn ghost";
      unmarkBtn.textContent = "Undo sent";
      unmarkBtn.addEventListener("click", () => unmarkSent(v));
      actions.appendChild(unmarkBtn);
    }

    const delBtn = document.createElement("button");
    delBtn.className = "btn ghost";
    delBtn.textContent = "Delete";
    delBtn.addEventListener("click", async () => {
      if (!confirm("Eyða þessu fyrirtæki? Það hverfur líka af kortinu.")) return;
      try {
        await deleteDoc(doc(db, "places", v.id));
        logActivity(`🗑️ Eyddi fyrirtæki: ${v.company || ""}`);
      } catch (e) {
        alert("Could not delete: " + e.message);
      }
    });
    actions.appendChild(delBtn);
    card.appendChild(actions);

    return card;
  }

  function formatDate(d) {
    if (!d) return "";
    if (typeof d === "string") {
      const parts = d.split("-");
      if (parts.length === 3) return `${Number(parts[2])}.${Number(parts[1])}.${parts[0]}`;
      return d;
    }
    if (d && typeof d.toDate === "function") d = d.toDate();
    if (d instanceof Date) return d.toLocaleDateString("is-IS");
    return String(d);
  }

  // ----- Emails (a company can have more than one) -----
  function parseEmails(str) {
    return [...new Set(
      String(str || "")
        .split(/[\s,;]+/)
        .map((s) => s.trim())
        .filter((s) => s.includes("@"))
    )];
  }
  // Normalised list of a place's emails (new `emails` array, falling back to legacy `email`)
  function emailsOf(v) {
    if (v && Array.isArray(v.emails) && v.emails.length) return v.emails;
    if (v && v.email) return parseEmails(v.email);
    return [];
  }

  // ----- Follow-up reminder: email sent 7+ days ago, still waiting for a reply -----
  const FOLLOWUP_DAYS = 7;
  function tsMillis(ts) {
    if (!ts) return null;
    if (typeof ts.toMillis === "function") return ts.toMillis();
    if (typeof ts.toDate === "function") return ts.toDate().getTime();
    if (typeof ts.seconds === "number") return ts.seconds * 1000;
    const d = new Date(ts);
    return isNaN(d.getTime()) ? null : d.getTime();
  }
  function startOfDayMs(ms) {
    const d = new Date(ms);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  }
  // Reminder snoozed = user picked a future date to be reminded again
  function isSnoozed(v) {
    return !!(v && v.followupSnoozeUntil && Date.now() < v.followupSnoozeUntil);
  }
  // Returns number of days since the email was sent if it's overdue (status still "bidpost"),
  // respecting the per-company "off" and "snooze until" settings. Else null.
  function followupDays(v) {
    if (!v || v.status !== "bidpost") return null;
    if (v.followupOff) return null;
    if (isSnoozed(v)) return null;
    const ms = tsMillis(v.emailSentAt);
    if (ms == null) return null;
    const days = Math.floor((Date.now() - ms) / 86400000);
    return days >= FOLLOWUP_DAYS ? days : null;
  }
  // Save a follow-up setting change on a place (off / snooze / reset)
  async function setFollowup(v, patch) {
    try {
      await updateDoc(doc(db, "places", v.id), { ...patch, updatedAt: serverTimestamp() });
    } catch (e) {
      alert("Tókst ekki að vista áminningu: " + e.message);
    }
  }
  // Inline menu to pick when the reminder should pop up again (quick options + date picker)
  function openSnoozeMenu(anchor, v) {
    const host = anchor.parentElement;
    const existing = host.querySelector(".snooze-menu");
    if (existing) { existing.remove(); return; }
    const menu = document.createElement("div");
    menu.className = "snooze-menu";
    const label = document.createElement("div");
    label.className = "snooze-label";
    label.textContent = "Minna mig aftur á:";
    menu.appendChild(label);
    for (const [txt, days] of [["+3 dagar", 3], ["+1 vika", 7], ["+2 vikur", 14]]) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "btn ghost small";
      b.textContent = txt;
      b.addEventListener("click", () =>
        setFollowup(v, { followupSnoozeUntil: startOfDayMs(Date.now() + days * 86400000), followupOff: deleteField() })
      );
      menu.appendChild(b);
    }
    const date = document.createElement("input");
    date.type = "date";
    date.min = new Date().toISOString().slice(0, 10);
    date.value = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
    menu.appendChild(date);
    const set = document.createElement("button");
    set.type = "button";
    set.className = "btn primary small";
    set.textContent = "Setja dag";
    set.addEventListener("click", () => {
      if (!date.value) return;
      setFollowup(v, { followupSnoozeUntil: new Date(date.value + "T00:00:00").getTime(), followupOff: deleteField() });
    });
    menu.appendChild(set);
    host.appendChild(menu);
  }
  function followupPlaces() {
    return companyRows()
      .filter((v) => followupDays(v) != null)
      .sort((a, b) => (tsMillis(a.emailSentAt) || 0) - (tsMillis(b.emailSentAt) || 0)); // oldest first
  }
  function renderFollowupBanner() {
    const banner = document.getElementById("followupBanner");
    if (!banner) return;
    const list = followupPlaces();
    const chip = document.querySelector(".cfilter-followup");
    if (chip) chip.textContent = list.length ? `⏰ Eftirfylgni (${list.length})` : "⏰ Eftirfylgni";
    if (!list.length) {
      banner.classList.add("hidden");
      banner.innerHTML = "";
      document.body.classList.remove("has-followup");
    } else {
      banner.classList.remove("hidden");
      document.body.classList.add("has-followup");
      banner.innerHTML = "";
      const txt = document.createElement("span");
      txt.className = "followup-text";
      txt.textContent = `⏰ ${list.length} ${list.length === 1 ? "fyrirtæki bíður" : "fyrirtæki bíða"} eftirfylgni — vika+ síðan tölvupóstur sendur`;
      const see = document.createElement("button");
      see.className = "followup-see";
      see.textContent = "Sjá";
      see.addEventListener("click", () => {
        companiesFilter = "followup";
        document.querySelectorAll(".cfilter").forEach((b) => b.classList.toggle("active", b.dataset.cfilter === "followup"));
        showView("companies");
        renderCompanies();
      });
      banner.appendChild(txt);
      banner.appendChild(see);
    }
    if (map && typeof map.invalidateSize === "function") setTimeout(() => map.invalidateSize(), 60);
  }

  // ----- Email composer (opens Outlook on the web, Microsoft 365) -----
  // Standard Fura price list. Material key matches the checklist values.
  // `label` is what appears in the email (e.g. checkbox says "Járn", email says "Stál").
  const PRICE_TABLE = {
    "Járn":            { label: "Stál",            price: 12  },
    "Ál":              { label: "Ál",              price: 76  },
    "Ryðfrítt stál":   { label: "Ryðfrítt stál",   price: 80  },
    "Messing":         { label: "Messing",         price: 357 },
    "Kopar":           { label: "Eir / Kopar",     price: 512 },
    "Hreinn koparvír": { label: "Hreinn koparvír", price: 562 },
    "Blý":             { label: "Blý",             price: null },
    "Zink":            { label: "Zink",            price: null },
    "Rafgeymar":       { label: "Rafgeymar",       price: null },
    "Hjólbarðar":      { label: "Hjólbarðar",      price: null },
  };

  async function composeEmail(v) {
    // Use the per-company prices we recorded where present, otherwise the default
    // price table. Materials come from what's checked, plus any extra materials
    // that have a recorded price (e.g. a custom "Kapall").
    const recorded = {};
    pricesOf(v).forEach((x) => { if (x.price != null && x.price !== "") recorded[x.mat] = x.price; });
    const mats = [];
    (v.materials || []).forEach((m) => { if (!mats.includes(m)) mats.push(m); });
    Object.keys(recorded).forEach((m) => { if (!mats.includes(m)) mats.push(m); });
    // Build the price list in that order
    const priceLines = [];
    for (const m of mats) {
      const info = PRICE_TABLE[m];
      const label = info ? info.label : m;
      let price;
      if (recorded[m] != null) price = `${recorded[m]} kr/kg.`;        // what we offered them
      else if (info && info.price != null) price = `${info.price} kr/kg.`; // default
      else price = "[verð] kr/kg.";
      priceLines.push(`${label}: ${price}`);
    }
    // Always include Blandaðir málmar at the end
    priceLines.push("Blandaðir málmar: 12 kr/kg.");

    const greet = v.contact ? `Sæll ${v.contact},` : "Sæll,";
    const lines = [
      greet,
      "",
      "Takk fyrir spjallið um daginn.",
      "",
      "Við getum boðið:",
      ...priceLines,
      "",
      "Við sækjum til ykkar og lánum ílát endurgjaldslaust.",
    ];
    if (v.notes && v.notes.trim()) {
      lines.push(
        "",
        `[Bæta hér við setningu út frá heimsókn: ${v.notes.trim()}]`
      );
    }
    lines.push(
      "",
      "Öll verð eru án VSK.",
      "",
      "Bestu kveðjur,",
      "Elvar Kristinn",
      "Fura"
    );
    const subject = "Verðtilboð fyrir málma";
    const body = lines.join("\n");
    // Open directly in Outlook on the web (Microsoft 365 / Fura account) with a
    // pre-filled draft. The newer deeplink/compose route stopped honouring the
    // `body` param for some tenants, so use the classic OWA compose route which
    // reliably prefills subject + body.
    const to = encodeURIComponent(emailsOf(v).join(";"));
    const url = `https://outlook.office.com/owa/?path=/mail/action/compose&to=${to}&subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
    // Copy the body to the clipboard too, so if Outlook ever drops it you can
    // just paste (Ctrl/Cmd+V) into the draft.
    try { await navigator.clipboard.writeText(body); } catch (_) {}
    window.open(url, "_blank", "noopener");
    // Note: just opens the draft. Use "Mark as sent" to record + flip map pin.
  }

  // ----- Mark / unmark email as sent (this is what flips the map pin) -----
  async function markAsSent(v) {
    const newStatus = ["spotta", "kobbi", "progress", "emailed", "visit"].includes(v.status) ? "bidpost" : v.status;
    try {
      await updateDoc(doc(db, "places", v.id), {
        emailSentAt: serverTimestamp(),
        status: newStatus,
        updatedAt: serverTimestamp(),
      });
    } catch (e) {
      alert("Could not mark sent: " + e.message);
      return;
    }
    logActivity(`✉️ Sendi tölvupóst: ${v.company || ""} (→ ${STATUS_LABEL["bidpost"]})`);
  }

  async function unmarkSent(v) {
    if (!confirm("Afmerkja sem sendan?")) return;
    const revert = (v.status === "bidpost" || v.status === "emailed") ? "progress" : v.status;
    try {
      await updateDoc(doc(db, "places", v.id), {
        emailSentAt: deleteField(),
        status: revert,
        updatedAt: serverTimestamp(),
      });
    } catch (e) {
      alert("Could not undo: " + e.message);
      return;
    }
  }

  // ============================================================
  //  Dagbók — Notes + Activity log (Punktar)
  // ============================================================
  const notesCol = collection(db, "diary_notes");
  const activityCol = collection(db, "activity");
  let journalNotes = [];
  let activityLog = [];
  const RETENTION_MS = 40 * 24 * 60 * 60 * 1000; // 40 days

  // ---- Símaskrá (phonebook) ----
  const contactsCol = collection(db, "contacts");
  let phonebook = [];

  onSnapshot(contactsCol, (snap) => {
    phonebook = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    renderPhonebook();
  }, (e) => console.error("contacts sync:", e));

  async function addContact() {
    const nameEl = document.getElementById("pbName");
    const compEl = document.getElementById("pbCompany");
    const phoneEl = document.getElementById("pbPhone");
    const emailEl = document.getElementById("pbEmail");
    const name = nameEl.value.trim();
    const company = compEl.value.trim();
    const phone = phoneEl.value.trim();
    const email = emailEl.value.trim();
    if (!name && !phone && !email) return;
    try {
      await addDoc(contactsCol, { name, company, phone, email, t: Date.now(), ts: serverTimestamp() });
      nameEl.value = ""; compEl.value = ""; phoneEl.value = ""; emailEl.value = "";
      nameEl.focus();
    } catch (e) { alert("Tókst ekki að vista: " + e.message); }
  }

  function renderPhonebook() {
    const box = document.getElementById("phonebookList");
    if (!box) return;
    const q = (document.getElementById("pbSearch").value || "").trim().toLowerCase();
    let rows = [...phonebook].sort((a, b) => (a.name || "").localeCompare(b.name || "", "is"));
    if (q) rows = rows.filter((c) => [c.name, c.company, c.phone, c.email].filter(Boolean).join(" ").toLowerCase().includes(q));
    box.innerHTML = "";
    if (!rows.length) { box.innerHTML = `<p class="muted">Engin nöfn enn.</p>`; return; }
    for (const c of rows) {
      const row = document.createElement("div");
      row.className = "pb-row";
      const info = document.createElement("div");
      info.className = "pb-info";
      const nm = document.createElement("div");
      nm.className = "pb-name";
      nm.textContent = c.name || "(nafnlaus)";
      info.appendChild(nm);
      if (c.company) {
        const co = document.createElement("button");
        co.className = "pb-company";
        co.textContent = "🏢 " + c.company;
        co.title = "Fara á fyrirtæki";
        co.addEventListener("click", () => {
          const pl = findPlaceByCompany(c.company);
          if (pl && typeof pl.lat === "number" && typeof pl.lng === "number") {
            showView("map");
            map.flyTo([pl.lat, pl.lng], 16);
            setTimeout(() => markers.get(pl.id)?.openPopup(), 400);
          } else {
            showView("companies");
            const cs = document.getElementById("companiesSearch");
            if (cs) { cs.value = c.company; renderCompanies(); }
          }
        });
        info.appendChild(co);
      }
      if (c.phone) {
        const tel = document.createElement("a");
        tel.className = "pb-phone";
        tel.href = "tel:" + c.phone.replace(/\s+/g, "");
        tel.textContent = "📞 " + c.phone;
        info.appendChild(tel);
      }
      if (c.email) {
        const em = document.createElement("a");
        em.className = "pb-email";
        em.href = "https://outlook.office.com/mail/deeplink/compose?to=" + encodeURIComponent(c.email);
        em.target = "_blank";
        em.rel = "noopener";
        em.textContent = "✉️ " + c.email;
        info.appendChild(em);
      }
      row.appendChild(info);
      const del = document.createElement("button");
      del.className = "pb-del";
      del.textContent = "×";
      del.title = "Eyða";
      del.addEventListener("click", async () => {
        if (!confirm("Eyða " + (c.name || "þessu") + " úr símaskrá?")) return;
        try { await deleteDoc(doc(db, "contacts", c.id)); } catch (e) { alert(e.message); }
      });
      row.appendChild(del);
      box.appendChild(row);
    }
  }

  document.getElementById("pbAdd").addEventListener("click", addContact);
  document.getElementById("pbSearch").addEventListener("input", renderPhonebook);
  document.getElementById("pbCompany").addEventListener("focus", fillNoteCompanyList);
  document.getElementById("pbPhone").addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); addContact(); }
  });
  document.getElementById("pbToggle").addEventListener("click", () => {
    const nowHidden = document.getElementById("phonebookBody").classList.toggle("hidden");
    document.getElementById("pbCaret").textContent = nowHidden ? "▸" : "▾";
  });

  // ---- Dagatal (calendar / to-do) ----
  const todosCol = collection(db, "todos");
  let todos = [];
  let calMonth = (() => { const d = new Date(); d.setDate(1); d.setHours(0, 0, 0, 0); return d; })();
  let calSelected = todayISO(); // "YYYY-MM-DD" of the day being viewed / composed for
  const CAL_WEEKDAYS = ["Mán", "Þri", "Mið", "Fim", "Fös", "Lau", "Sun"];

  onSnapshot(todosCol, (snap) => {
    todos = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    renderCalendar();
    renderDayPanel();
  }, (e) => console.error("todos sync:", e));

  function isoOf(d) {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }

  async function toggleTodoDone(td) {
    const nowDone = !td.done;
    try {
      await updateDoc(doc(db, "todos", td.id), { done: nowDone, updatedAt: serverTimestamp() });
      if (nowDone) logActivity(`✅ Búið: ${td.title || "verk"}${td.company ? " — " + td.company : ""}`);
    } catch (e) { alert(e.message); }
  }

  function fillContactNamesList() {
    const dl = document.getElementById("contactNamesList");
    if (!dl) return;
    const names = [...new Set(phonebook.map((c) => c.name).filter(Boolean))].sort((a, b) => a.localeCompare(b, "is"));
    dl.innerHTML = names.map((n) => `<option value="${n.replace(/"/g, "&quot;")}"></option>`).join("");
  }

  async function addTodo() {
    const t = document.getElementById("tdTitle");
    const co = document.getElementById("tdCompany");
    const pe = document.getElementById("tdPeople");
    const no = document.getElementById("tdNotes");
    const title = t.value.trim();
    if (!title) return;
    const dd = document.getElementById("tdDate");
    const date = (dd && dd.value) || calSelected || todayISO();
    try {
      await addDoc(todosCol, {
        title, date, company: co.value.trim(), people: pe.value.trim(),
        notes: no.value.trim(), done: false, t: Date.now(), ts: serverTimestamp(),
      });
      t.value = ""; co.value = ""; pe.value = ""; no.value = "";
      t.focus();
    } catch (e) { alert("Tókst ekki að vista: " + e.message); }
  }

  function renderCalendar() {
    const grid = document.getElementById("calGrid");
    const label = document.getElementById("calMonthLabel");
    if (!grid) return;
    const year = calMonth.getFullYear(), month = calMonth.getMonth();
    label.textContent = MONTHS_IS[month].charAt(0).toUpperCase() + MONTHS_IS[month].slice(1) + " " + year;

    const byDate = {};
    for (const t of todos) { if (!t.date) continue; (byDate[t.date] = byDate[t.date] || []).push(t); }

    grid.innerHTML = "";
    const head = document.createElement("div");
    head.className = "cal-weekdays";
    for (const d of CAL_WEEKDAYS) {
      const c = document.createElement("div"); c.className = "cal-wd"; c.textContent = d; head.appendChild(c);
    }
    grid.appendChild(head);

    const first = new Date(year, month, 1);
    const offset = (first.getDay() + 6) % 7; // Monday = 0
    const start = new Date(year, month, 1 - offset);
    const todayStr = isoOf(new Date());

    const body = document.createElement("div");
    body.className = "cal-body";
    for (let i = 0; i < 42; i++) {
      const cd = new Date(start); cd.setDate(start.getDate() + i);
      const iso = isoOf(cd);
      const inMonth = cd.getMonth() === month;
      const cell = document.createElement("div");
      cell.className = "cal-cell" + (inMonth ? "" : " other") + (iso === todayStr ? " today" : "") + (iso === calSelected ? " selected" : "");
      const num = document.createElement("div");
      num.className = "cal-num";
      num.textContent = cd.getDate();
      cell.appendChild(num);
      const items = (byDate[iso] || []).sort((a, b) => (a.t || 0) - (b.t || 0));
      for (const t of items.slice(0, 4)) {
        const chip = document.createElement("div");
        chip.className = "cal-item" + (t.done ? " done" : "");
        chip.textContent = (t.done ? "✓ " : "") + (t.title || "");
        chip.title = t.done ? "Búið — smelltu til að afmerkja" : "Smelltu til að merkja búið";
        chip.addEventListener("click", (e) => { e.stopPropagation(); toggleTodoDone(t); });
        cell.appendChild(chip);
      }
      if (items.length > 4) {
        const more = document.createElement("div");
        more.className = "cal-more";
        more.textContent = "+" + (items.length - 4) + " fleiri";
        cell.appendChild(more);
      }
      cell.addEventListener("click", () => {
        calSelected = iso;
        const dd = document.getElementById("tdDate");
        if (dd) dd.value = iso;
        renderCalendar();
        renderDayPanel();
      });
      body.appendChild(cell);
    }
    grid.appendChild(body);
  }

  function buildTodoRow(td) {
    const row = document.createElement("div");
    row.className = "todo-row" + (td.done ? " done" : "");
    const chk = document.createElement("button");
    chk.className = "todo-check" + (td.done ? " on" : "");
    chk.textContent = td.done ? "✓" : "";
    chk.title = td.done ? "Afmerkja" : "Merkja búið";
    chk.addEventListener("click", () => toggleTodoDone(td));
    row.appendChild(chk);

    const body = document.createElement("div");
    body.className = "todo-body";
    const title = document.createElement("div");
    title.className = "todo-title";
    title.textContent = td.title || "";
    body.appendChild(title);
    if (td.people) {
      const p = document.createElement("div"); p.className = "todo-meta"; p.textContent = "👤 " + td.people; body.appendChild(p);
    }
    if (td.company) {
      const co = document.createElement("button");
      co.className = "todo-company";
      co.textContent = "🏢 " + td.company;
      co.title = "Fara á fyrirtæki";
      co.addEventListener("click", () => {
        const pl = findPlaceByCompany(td.company);
        if (pl && typeof pl.lat === "number" && typeof pl.lng === "number") {
          showView("map"); map.flyTo([pl.lat, pl.lng], 16); setTimeout(() => markers.get(pl.id)?.openPopup(), 400);
        } else {
          showView("companies"); const cs = document.getElementById("companiesSearch"); if (cs) { cs.value = td.company; renderCompanies(); }
        }
      });
      body.appendChild(co);
    }
    if (td.notes) {
      const n = document.createElement("div"); n.className = "todo-notes"; n.textContent = td.notes; body.appendChild(n);
    }
    row.appendChild(body);

    const del = document.createElement("button");
    del.className = "todo-del";
    del.textContent = "×";
    del.title = "Eyða";
    del.addEventListener("click", async () => {
      if (!confirm("Eyða þessu verki?")) return;
      try { await deleteDoc(doc(db, "todos", td.id)); } catch (e) { alert(e.message); }
    });
    row.appendChild(del);
    return row;
  }

  function renderDayPanel() {
    const titleEl = document.getElementById("calDayTitle");
    const list = document.getElementById("calDayList");
    if (!list) return;
    titleEl.textContent = calSelected ? "📋 " + formatDate(calSelected) : "";
    const items = todos
      .filter((t) => t.date === calSelected)
      .sort((a, b) => (!!a.done !== !!b.done) ? (a.done ? 1 : -1) : ((a.t || 0) - (b.t || 0)));
    list.innerHTML = "";
    if (!items.length) { list.innerHTML = `<p class="muted">Ekkert skráð þennan dag.</p>`; }
    else for (const td of items) list.appendChild(buildTodoRow(td));
  }

  document.getElementById("calPrev").addEventListener("click", () => { calMonth.setMonth(calMonth.getMonth() - 1); renderCalendar(); });
  document.getElementById("calNext").addEventListener("click", () => { calMonth.setMonth(calMonth.getMonth() + 1); renderCalendar(); });
  document.getElementById("calToday").addEventListener("click", () => {
    const d = new Date(); d.setDate(1); d.setHours(0, 0, 0, 0); calMonth = d;
    calSelected = todayISO(); document.getElementById("tdDate").value = calSelected; renderCalendar(); renderDayPanel();
  });
  document.getElementById("tdDate").addEventListener("change", (e) => {
    calSelected = e.target.value || todayISO();
    renderCalendar(); renderDayPanel();
  });
  document.getElementById("tdAdd").addEventListener("click", addTodo);
  document.getElementById("tdCompany").addEventListener("focus", fillNoteCompanyList);
  document.getElementById("tdPeople").addEventListener("focus", fillContactNamesList);
  document.getElementById("tdTitle").addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); addTodo(); }
  });
  document.getElementById("tdDate").value = calSelected;
  renderDayPanel();

  function logActivity(text, type) {
    if (!text) return;
    const entry = { text, t: Date.now(), ts: serverTimestamp() };
    if (type) entry.type = type;
    addDoc(activityCol, entry).catch((e) => console.error("log:", e));
  }

  const MONTHS_IS = ["janúar", "febrúar", "mars", "apríl", "maí", "júní", "júlí", "ágúst", "september", "október", "nóvember", "desember"];

  // Did this activity entry represent landing a NEW customer?
  function isNewCustomerLog(a) {
    if (a.type === "new_customer") return true;
    const t = a.text || "";
    if (!t.includes("Nýr kúnni")) return false;
    if (t.startsWith("➕")) return true;              // created as customer
    if (t.includes("→")) return (t.split("→")[1] || "").split("(")[0].includes("Nýr kúnni"); // moved TO customer
    return false;
  }

  // Pull the company name out of a new-customer activity entry
  function extractCustomerName(a) {
    if (a.company) return a.company;
    let t = (a.text || "").replace(/^\S+\s/, ""); // drop leading emoji
    t = t.replace(/^Nýtt fyrirtæki:\s*/, "").replace(/^Ný nál:\s*/, "");
    return t.split(" — ")[0].split(": staða")[0].trim();
  }

  let customerListOpen = false;

  function renderCustomerCounter() {
    const textEl = document.getElementById("customerCounterText");
    const btn = document.getElementById("customerCounterBtn");
    const listEl = document.getElementById("customerCounterList");
    if (!textEl) return;
    const now = new Date();
    const entries = activityLog
      .filter((a) => {
        if (typeof a.t !== "number") return false;
        const d = new Date(a.t);
        return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && isNewCustomerLog(a);
      })
      .sort((a, b) => (b.t || 0) - (a.t || 0));
    textEl.textContent = `🟢 Nýir viðskiptavinir í ${MONTHS_IS[now.getMonth()]}: ${entries.length}`;
    const names = [...new Set(entries.map(extractCustomerName).filter(Boolean))];
    listEl.innerHTML = "";
    for (const n of names) {
      const row = document.createElement("div");
      row.className = "customer-list-item";
      row.textContent = "🟢 " + n;
      listEl.appendChild(row);
    }
    btn.hidden = entries.length === 0;
    btn.textContent = customerListOpen ? "fela" : "sjá";
    listEl.hidden = !customerListOpen || entries.length === 0;
  }

  document.getElementById("customerCounterBtn").addEventListener("click", () => {
    customerListOpen = !customerListOpen;
    renderCustomerCounter();
  });

  // 📜 Saga: every new-customer landing, all time, grouped by month (newest first)
  function renderSaga() {
    const totalEl = document.getElementById("sagaTotal");
    const listEl = document.getElementById("sagaList");
    if (!listEl) return;
    const entries = activityLog
      .filter((a) => isNewCustomerLog(a) && typeof a.t === "number")
      .sort((a, b) => (b.t || 0) - (a.t || 0));
    if (totalEl) totalEl.textContent = `🟢 Nýir viðskiptavinir samtals: ${entries.length}`;
    listEl.innerHTML = "";
    if (!entries.length) {
      listEl.innerHTML = `<p class="muted">Engir landaðir viðskiptavinir skráðir enn.</p>`;
      return;
    }
    const groups = new Map();
    for (const a of entries) {
      const d = new Date(a.t);
      const key = d.getFullYear() + "-" + d.getMonth();
      if (!groups.has(key)) groups.set(key, { y: d.getFullYear(), m: d.getMonth(), items: [] });
      groups.get(key).items.push(a);
    }
    for (const g of groups.values()) {
      const block = document.createElement("div");
      block.className = "saga-month";
      const h = document.createElement("h3");
      h.className = "saga-month-title";
      const name = MONTHS_IS[g.m].charAt(0).toUpperCase() + MONTHS_IS[g.m].slice(1);
      h.innerHTML = `${name} ${g.y} <span class="saga-count">${g.items.length}</span>`;
      block.appendChild(h);
      for (const a of g.items) {
        const row = document.createElement("div");
        row.className = "saga-item";
        row.textContent = "🟢 " + extractCustomerName(a) + " — " + fmtDateTime(a.t);
        block.appendChild(row);
      }
      listEl.appendChild(block);
    }
  }

  function fmtDateTime(ms) {
    if (typeof ms !== "number") return "";
    const d = new Date(ms);
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getDate()}.${d.getMonth() + 1}.${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  // Notes linked to a given company (matched by name)
  function notesForCompany(name) {
    const norm = (s) => (s || "").toLowerCase().trim().replace(/\s*ehf\.?$/i, "").trim();
    const key = norm(name);
    if (!key) return [];
    return journalNotes.filter((n) => norm(n.company) === key).sort((a, b) => (b.t || 0) - (a.t || 0));
  }

  // Build a read-only block of the notes linked to a company (for card + map popup)
  function buildLinkedNotesEl(name, variant) {
    const notes = notesForCompany(name);
    if (!notes.length) return null;
    const box = document.createElement("div");
    box.className = "linked-notes" + (variant === "popup" ? " linked-notes-popup" : "");
    const head = document.createElement("div");
    head.className = "linked-notes-head";
    head.textContent = "📝 Minnispunktar (" + notes.length + ")";
    box.appendChild(head);
    for (const n of notes) {
      const item = document.createElement("div");
      item.className = "linked-note";
      const meta = document.createElement("div");
      meta.className = "linked-note-meta";
      meta.textContent = fmtDateTime(n.t);
      if (n.author) {
        const who = document.createElement("span");
        who.className = "note-author-badge";
        who.textContent = n.author;
        who.style.background = AUTHOR_COLOR[n.author] || "#64748b";
        meta.appendChild(who);
      }
      const body = document.createElement("div");
      body.className = "linked-note-body";
      body.textContent = n.text || "";
      item.appendChild(meta);
      item.appendChild(body);
      box.appendChild(item);
    }
    return box;
  }

  // Dagbók-note composer + list inside the company form ("Sjá nánar" / "Nýtt").
  // Lets you log a diary note straight onto the company, with a date you can set,
  // and shows every diary entry filed under that company.
  let clNoteAuthor = "Elvar"; // default author for the in-form diary composer
  function setChecklistLinkedNotes(name) {
    const box = document.getElementById("checklistLinkedNotes");
    if (!box) return;
    box.innerHTML = "";
    const section = document.createElement("div");
    section.className = "cl-notes";

    const head = document.createElement("div");
    head.className = "cl-notes-head";
    head.id = "clNotesHead";
    section.appendChild(head);

    // ----- Composer -----
    const comp = document.createElement("div");
    comp.className = "cl-note-input";
    const auth = document.createElement("div");
    auth.className = "note-authors";
    NOTE_AUTHORS.forEach((a) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "note-author-btn" + (a === clNoteAuthor ? " active" : "");
      b.textContent = a;
      b.style.setProperty("--author-c", AUTHOR_COLOR[a]);
      b.addEventListener("click", () => {
        clNoteAuthor = a;
        auth.querySelectorAll(".note-author-btn").forEach((x) => x.classList.toggle("active", x === b));
      });
      auth.appendChild(b);
    });
    comp.appendChild(auth);

    const ta = document.createElement("textarea");
    ta.className = "cl-note-text";
    ta.rows = 2;
    ta.placeholder = "Skrifaðu dagbókarfærslu…";
    comp.appendChild(ta);

    const row = document.createElement("div");
    row.className = "cl-note-row";
    const date = document.createElement("input");
    date.type = "date";
    date.className = "cl-note-date";
    date.value = todayISO();
    date.title = "Dagsetning færslunnar";
    row.appendChild(date);
    const add = document.createElement("button");
    add.type = "button";
    add.className = "btn primary small";
    add.textContent = "Bæta við dagbók";
    add.addEventListener("click", async () => {
      const text = ta.value.trim();
      const company = checklistForm.company.value.trim();
      if (!text) return;
      if (!company) { alert("Skrifaðu nafn fyrirtækis fyrst svo færslan tengist því."); return; }
      const t = date.value ? new Date(date.value + "T12:00:00").getTime() : Date.now();
      try {
        await addDoc(notesCol, { text, company, author: clNoteAuthor, t, ts: serverTimestamp() });
        ta.value = "";
        date.value = todayISO();
      } catch (e) { alert("Tókst ekki að vista: " + e.message); }
    });
    row.appendChild(add);
    comp.appendChild(row);
    section.appendChild(comp);

    // ----- Existing entries (filled by refreshChecklistNotesList) -----
    const list = document.createElement("div");
    list.className = "cl-notes-list";
    list.id = "clNotesList";
    section.appendChild(list);

    box.appendChild(section);
    refreshChecklistNotesList();
  }

  // Re-render just the header + list of diary entries for the company currently in the form.
  // Kept separate from the composer so live updates never wipe a draft you're typing.
  function refreshChecklistNotesList() {
    const head = document.getElementById("clNotesHead");
    const list = document.getElementById("clNotesList");
    if (!head || !list) return;
    const name = checklistForm.company.value.trim();
    const notes = name ? notesForCompany(name) : [];
    head.textContent = "📝 Dagbókarfærslur" + (notes.length ? " (" + notes.length + ")" : "");
    list.innerHTML = "";
    if (!notes.length) {
      const empty = document.createElement("p");
      empty.className = "cl-notes-empty muted";
      empty.textContent = name ? "Engar dagbókarfærslur enn fyrir þetta fyrirtæki." : "Skrifaðu nafn fyrirtækis til að tengja dagbókarfærslur.";
      list.appendChild(empty);
      return;
    }
    for (const n of notes) {
      const item = document.createElement("div");
      item.className = "linked-note";
      const meta = document.createElement("div");
      meta.className = "linked-note-meta";
      meta.textContent = fmtDateTime(n.t);
      if (n.author) {
        const who = document.createElement("span");
        who.className = "note-author-badge";
        who.textContent = n.author;
        who.style.background = AUTHOR_COLOR[n.author] || "#64748b";
        meta.appendChild(who);
      }
      const del = document.createElement("button");
      del.type = "button";
      del.className = "cl-note-del";
      del.textContent = "×";
      del.title = "Eyða";
      del.addEventListener("click", async () => {
        if (!confirm("Eyða þessari dagbókarfærslu?")) return;
        try { await deleteDoc(doc(db, "diary_notes", n.id)); } catch (e) { alert(e.message); }
      });
      meta.appendChild(del);
      const body = document.createElement("div");
      body.className = "linked-note-body";
      body.textContent = n.text || "";
      item.appendChild(meta);
      item.appendChild(body);
      list.appendChild(item);
    }
  }

  onSnapshot(notesCol, (snap) => {
    journalNotes = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    renderNotes();
    renderCompanies();   // so linked notes show on company cards
    renderMarkers();     // so linked notes show in map popups
    const clView = document.getElementById("checklistView");
    if (clView && !clView.classList.contains("hidden")) refreshChecklistNotesList();
  }, (e) => console.error("notes sync:", e));

  onSnapshot(activityCol, (snap) => {
    activityLog = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    const cutoff = Date.now() - RETENTION_MS;
    for (const a of activityLog) {
      // Keep "new customer" landings forever so Saga shows all-time history;
      // only the ordinary 40-day Punktar entries get purged.
      if (a.type === "new_customer") continue;
      if (typeof a.t === "number" && a.t < cutoff) deleteDoc(doc(db, "activity", a.id)).catch(() => {});
    }
    renderLog();
    renderCustomerCounter();
    renderSaga();
  }, (e) => console.error("activity sync:", e));

  function enterNoteEdit(card, n) {
    card.innerHTML = "";
    card.classList.add("editing");
    let editAuthor = n.author || noteAuthor;
    const auth = document.createElement("div");
    auth.className = "note-authors";
    NOTE_AUTHORS.forEach((a) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "note-author-btn" + (a === editAuthor ? " active" : "");
      b.textContent = a;
      b.style.setProperty("--author-c", AUTHOR_COLOR[a]);
      b.addEventListener("click", () => {
        editAuthor = a;
        auth.querySelectorAll(".note-author-btn").forEach((x) => x.classList.toggle("active", x === b));
      });
      auth.appendChild(b);
    });
    const ta = document.createElement("textarea");
    ta.className = "note-edit-text";
    ta.rows = 3;
    ta.value = n.text || "";
    const comp = document.createElement("input");
    comp.className = "note-edit-company";
    comp.setAttribute("list", "noteCompanyList");
    comp.placeholder = "🏢 Tengja við fyrirtæki (valfrjálst)…";
    comp.value = n.company || "";
    fillNoteCompanyList();
    const row = document.createElement("div");
    row.className = "note-edit-actions";
    const save = document.createElement("button");
    save.className = "btn primary small";
    save.textContent = "Vista";
    save.addEventListener("click", async () => {
      const t = ta.value.trim();
      if (!t) return;
      try {
        await updateDoc(doc(db, "diary_notes", n.id), {
          text: t, company: comp.value.trim(), author: editAuthor, updatedAt: serverTimestamp(),
        });
      } catch (e) { alert("Tókst ekki að vista: " + e.message); }
    });
    const cancel = document.createElement("button");
    cancel.className = "btn ghost small";
    cancel.textContent = "Hætta við";
    cancel.addEventListener("click", renderNotes);
    row.appendChild(save);
    row.appendChild(cancel);
    card.appendChild(auth);
    card.appendChild(ta);
    card.appendChild(comp);
    card.appendChild(row);
    ta.focus();
  }

  function renderNotes() {
    const box = document.getElementById("notesList");
    if (!box) return;
    let rows = [...journalNotes].sort((a, b) => (b.t || 0) - (a.t || 0));
    if (noteAuthorFilter !== "all") rows = rows.filter((n) => (n.author || "") === noteAuthorFilter);
    box.innerHTML = "";
    if (!rows.length) { box.innerHTML = `<p class="muted">Engir minnispunktar enn.</p>`; return; }
    for (const n of rows) {
      const card = document.createElement("div");
      card.className = "note-card";
      const head = document.createElement("div");
      head.className = "note-head";
      const meta = document.createElement("div");
      meta.className = "note-meta";
      meta.textContent = fmtDateTime(n.t);
      if (n.author) {
        const who = document.createElement("span");
        who.className = "note-author-badge";
        who.textContent = n.author;
        who.style.background = AUTHOR_COLOR[n.author] || "#64748b";
        meta.appendChild(who);
      }
      const actions = document.createElement("div");
      actions.className = "note-actions";
      const edit = document.createElement("button");
      edit.className = "note-edit";
      edit.textContent = "edit";
      edit.title = "Laga";
      edit.addEventListener("click", () => enterNoteEdit(card, n));
      const del = document.createElement("button");
      del.className = "note-del";
      del.textContent = "×";
      del.title = "Eyða";
      del.addEventListener("click", async () => {
        if (!confirm("Eyða þessum punkti?")) return;
        try { await deleteDoc(doc(db, "diary_notes", n.id)); } catch (e) { alert(e.message); }
      });
      actions.appendChild(edit);
      actions.appendChild(del);
      head.appendChild(meta);
      head.appendChild(actions);
      const body = document.createElement("div");
      body.className = "note-body";
      body.textContent = n.text || "";
      card.appendChild(head);
      card.appendChild(body);
      if (n.company) {
        const foot = document.createElement("div");
        foot.className = "note-foot";
        const chip = document.createElement("button");
        chip.className = "note-company";
        chip.textContent = "🏢 " + n.company;
        chip.title = "Fara á fyrirtæki á korti";
        chip.addEventListener("click", () => {
          const pl = findPlaceByCompany(n.company);
          if (pl && typeof pl.lat === "number" && typeof pl.lng === "number") {
            showView("map");
            map.flyTo([pl.lat, pl.lng], 16);
            setTimeout(() => markers.get(pl.id)?.openPopup(), 400);
          } else {
            // no map pin — open it in the Companies list instead
            showView("companies");
            const cs = document.getElementById("companiesSearch");
            if (cs) { cs.value = n.company; renderCompanies(); }
          }
        });
        foot.appendChild(chip);
        card.appendChild(foot);
      }
      box.appendChild(card);
    }
  }

  function renderLog() {
    const box = document.getElementById("logList");
    if (!box) return;
    const cutoff = Date.now() - RETENTION_MS;
    const rows = activityLog
      .filter((a) => typeof a.t !== "number" || a.t >= cutoff)
      .sort((a, b) => (b.t || 0) - (a.t || 0));
    box.innerHTML = "";
    if (!rows.length) { box.innerHTML = `<p class="muted">Ekkert skráð enn.</p>`; return; }
    for (const a of rows) {
      const row = document.createElement("div");
      row.className = "log-row";
      const t = document.createElement("span");
      t.className = "log-time";
      t.textContent = fmtDateTime(a.t);
      const txt = document.createElement("span");
      txt.className = "log-text";
      txt.textContent = a.text || "";
      row.appendChild(t);
      row.appendChild(txt);
      box.appendChild(row);
    }
  }

  const noteTextEl = document.getElementById("noteText");
  const noteCompanyEl = document.getElementById("noteCompany");

  const NOTE_AUTHORS = ["Gunnar", "Elvar", "Kobbi"];
  const AUTHOR_COLOR = { Gunnar: "#2563eb", Elvar: "#16a34a", Kobbi: "#92400e" };
  let noteAuthor = "Elvar";
  try { const s = localStorage.getItem("scrapmap_note_author"); if (NOTE_AUTHORS.includes(s)) noteAuthor = s; } catch (e) {}
  let noteAuthorFilter = "all";

  function refreshAuthorButtons() {
    document.querySelectorAll("#noteAuthors .note-author-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.author === noteAuthor);
      b.style.setProperty("--author-c", AUTHOR_COLOR[b.dataset.author] || "#64748b");
    });
  }
  document.querySelectorAll("#noteAuthors .note-author-btn").forEach((b) => {
    b.addEventListener("click", () => {
      noteAuthor = b.dataset.author;
      try { localStorage.setItem("scrapmap_note_author", noteAuthor); } catch (e) {}
      refreshAuthorButtons();
    });
  });
  refreshAuthorButtons();

  document.querySelectorAll("#noteFilter .note-filter-btn").forEach((b) => {
    b.addEventListener("click", () => {
      noteAuthorFilter = b.dataset.af;
      document.querySelectorAll("#noteFilter .note-filter-btn").forEach((x) => x.classList.toggle("active", x === b));
      renderNotes();
    });
  });

  function fillNoteCompanyList() {
    const dl = document.getElementById("noteCompanyList");
    if (!dl) return;
    // Suggest every company we've already registered — map pins AND the Companies list
    const names = [...new Set(places.map((p) => p.name).filter(Boolean))].sort((a, b) => a.localeCompare(b, "is"));
    dl.innerHTML = names.map((n) => `<option value="${n.replace(/"/g, "&quot;")}"></option>`).join("");
  }
  noteCompanyEl.addEventListener("focus", fillNoteCompanyList);

  async function addNote() {
    const text = noteTextEl.value.trim();
    if (!text) return;
    const company = noteCompanyEl.value.trim();
    try {
      await addDoc(notesCol, { text, company, author: noteAuthor, t: Date.now(), ts: serverTimestamp() });
      noteTextEl.value = "";
      noteCompanyEl.value = "";
    } catch (e) {
      alert("Tókst ekki að vista: " + e.message);
    }
  }
  document.getElementById("noteAdd").addEventListener("click", addNote);
  // Enter = new note, Shift+Enter = line break
  noteTextEl.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      addNote();
    }
  });
}
