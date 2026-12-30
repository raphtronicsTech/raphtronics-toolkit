/* Raphtronics Hub cloud notebook. No private/admin credentials belong here. */
(() => {
  "use strict";
  const $ = id => document.getElementById(id);
  const controls = ["noteTitle", "noteCategory", "noteBody"];
  const columns = "id,title,category,body,created_at,updated_at,revision";
  let client = null, user = null, initialized = false, sessionKnown = false;
  let notes = [], current = null, dirty = false, conflict = false;
  let epoch = 0, refreshSequence = 0, editVersion = 0, timer = null, saveTask = null, transitioning = false;

  function message(id, text, kind = "") {
    $(id).textContent = text;
    $(id).dataset.kind = kind;
  }
  function setupMessage(text) {
    $("notesSetup").hidden = false;
    $("notesLogin").hidden = true;
    $("notesWorkspace").hidden = true;
    message("notesSetupMessage", text, "error");
  }
  function publicKeyIsValid(key) {
    if (typeof key !== "string") return false;
    if (/^sb_publishable_[A-Za-z0-9_-]+$/.test(key)) return true;
    // Legacy anon JWTs are also supported; a service_role JWT is NOT.
    try {
      const piece = key.split(".")[1];
      const payload = JSON.parse(atob(piece.replace(/-/g, "+").replace(/_/g, "/")));
      return key.split(".").length === 3 && payload.role === "anon";
    } catch (_) { return false; }
  }
  async function initialize() {
    if (initialized) return;
    initialized = true;
    const config = window.RAPH_NOTES_CONFIG || {};
    if (!/^https:\/\/[a-z0-9-]+\.supabase\.co\/?$/.test(config.url || "") ||
        !publicKeyIsValid(config.publishableKey)) {
      setupMessage("Enter your Supabase project URL and public publishable (or legacy anon) key in notes-config.js. Never use a secret or service_role key.");
      return;
    }
    if (!window.supabase || typeof window.supabase.createClient !== "function") {
      setupMessage("The Supabase library could not load. Check your connection and reload the page.");
      return;
    }
    try {
      client = window.supabase.createClient(config.url.replace(/\/$/, ""), config.publishableKey, {
        auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false, storageKey: "raphtronics-cloud-notes-auth" }
      });
      client.auth.onAuthStateChange((_event, session) => {
        // Avoid calling other SDK methods synchronously from the auth callback.
        setTimeout(() => applySession(session), 0);
      });
      const {data, error} = await client.auth.getSession();
      if (error) throw error;
      applySession(data.session);
    } catch (error) {
      setupMessage("Could not start the cloud notebook. Check your project settings and connection, then reload.");
    }
  }
  function clearTimer() { if (timer !== null) clearTimeout(timer); timer = null; }
  function applySession(session) {
    const next = session?.user || null;
    if (sessionKnown && user?.id === next?.id) return;
    sessionKnown = true;
    epoch++;
    refreshSequence++;
    clearTimer();
    saveTask = null;
    transitioning = false;
    user = next;
    notes = [];
    setEditor(null);
    $("notesSetup").hidden = true;
    $("notesLogin").hidden = !!user;
    $("notesWorkspace").hidden = !user;
    $("notesAccountActions").hidden = !user;
    $("notesUser").textContent = user?.email || "";
    $("notesPassword").value = "";
    $("noteSearch").value = "";
    $("noteImportFile").value = "";
    $("notesLoginButton").disabled = false;
    message("notesGlobalMessage", "");
    message("notesAuthMessage", "");
    renderList();
    if (user) void syncNotes();
  }

  function setView(view) {
    const showNotes = view === "notes";
    $("resourcesView").hidden = showNotes;
    $("notesView").hidden = !showNotes;
    $("downloadsTab").setAttribute("aria-pressed", String(!showNotes));
    $("notesTab").setAttribute("aria-pressed", String(showNotes));
    if (showNotes) {
      void initialize();
      if (user) void syncNotes();
    }
  }
  $("downloadsTab").addEventListener("click", () => setView("downloads"));
  $("notesTab").addEventListener("click", () => setView("notes"));

  $("notesLoginForm").addEventListener("submit", async event => {
    event.preventDefault();
    if (!client) return;
    $("notesLoginButton").disabled = true;
    message("notesAuthMessage", "Signing in...");
    try {
      const {data, error} = await client.auth.signInWithPassword({
        email: $("notesEmail").value.trim(), password: $("notesPassword").value
      });
      if (error) throw error;
      applySession(data.session);
    } catch (error) {
      message("notesAuthMessage", "Sign-in failed. Check your email, password and project status.", "error");
    } finally {
      $("notesPassword").value = "";
      $("notesLoginButton").disabled = false;
    }
  });

  function formatDate(value) {
    if (!value) return "";
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? "" : date.toLocaleString([], {dateStyle:"medium", timeStyle:"short"});
  }
  function renderList() {
    const query = $("noteSearch").value.toLowerCase().trim();
    $("noteList").replaceChildren();
    const filtered = notes.filter(note => [note.title,note.category,note.body].some(value => String(value || "").toLowerCase().includes(query)));
    for (const note of filtered) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "note-list-item";
      button.setAttribute("aria-current", String(current?.id === note.id));
      const title = document.createElement("strong");
      title.textContent = note.title;
      const meta = document.createElement("small");
      meta.textContent = [note.category || "Ideas", formatDate(note.updated_at)].filter(Boolean).join(" · ");
      button.append(title, meta);
      button.addEventListener("click", () => { void selectNote(note.id); });
      $("noteList").append(button);
    }
    $("noteListEmpty").hidden = filtered.length > 0;
    $("noteListEmpty").textContent = notes.length ? "No matching notes." : "No saved notes yet.";
  }
  function sortNotes() {
    notes.sort((a,b) => b.updated_at.localeCompare(a.updated_at) || a.id.localeCompare(b.id));
  }
  function storeRow(row) {
    notes = notes.filter(note => note.id !== row.id);
    notes.push(row);
    sortNotes();
    renderList();
  }
  async function fetchAllRows() {
    const result = [];
    const pageSize = 200;
    for (let start = 0;; start += pageSize) {
      const {data,error} = await client.from("raph_notes").select(columns)
        .order("updated_at",{ascending:false}).order("id",{ascending:true}).range(start,start+pageSize-1);
      if (error) throw error;
      result.push(...data);
      if (data.length < pageSize) return result;
    }
  }
  async function syncNotes() {
    if (!client || !user) return false;
    const activeEpoch = epoch;
    const seq = ++refreshSequence;
    message("notesGlobalMessage", "Synchronizing notes...");
    try {
      const rows = await fetchAllRows();
      if (activeEpoch !== epoch || seq !== refreshSequence) return false;
      notes = rows;
      if (current?.revision != null && !dirty && !saveTask && !transitioning) {
        const newer = notes.find(note => note.id === current.id);
        if (!newer) setEditor(null);
        else if (newer.revision !== current.revision) setEditor(newer);
      }
      renderList();
      message("notesGlobalMessage", "Synced " + new Date().toLocaleTimeString([], {hour:"2-digit", minute:"2-digit"}), "success");
      return true;
    } catch(error) {
      if (activeEpoch === epoch && seq === refreshSequence) {
        message("notesGlobalMessage", "Sync failed. Check your connection, database setup or paused project.", "error");
      }
      return false;
    }
  }
  $("notesSync").addEventListener("click", () => { void syncNotes(); });
  $("noteSearch").addEventListener("input",renderList);
  window.addEventListener("focus", () => { if (user && !$("notesView").hidden) void syncNotes(); });
  // Pull changes from other devices while actively viewing the notebook.
  setInterval(() => {
    if (user && !$("notesView").hidden && document.visibilityState === "visible" && !saveTask && !transitioning) void syncNotes();
  }, 30000);

  function draft() {
    return {title: $("noteTitle").value.trim() || "Untitled note", category: $("noteCategory").value.trim() || "Ideas", body: $("noteBody").value};
  }
  function setConflict(value) {
    conflict = value;
    $("noteCopy").hidden = !value;
    $("noteReload").hidden = !value;
  }
  function setEditor(row) {
    clearTimer();
    dirty = false;
    editVersion++;
    setConflict(false);
    current = row;
    $("noteEditor").hidden = !row;
    $("noteEditorEmpty").hidden = !!row;
    $("noteTitle").value = row?.title || "";
    $("noteCategory").value = row?.category || "";
    $("noteBody").value = row?.body || "";
    message("noteSaveStatus", row?.revision ? "Saved to cloud" : row ? "New note — start typing" : "", row?.revision ? "success" : "");
    setTransition(false);
    renderList();
  }
  function setTransition(active) {
    transitioning = active;
    for (const id of [...controls,"noteNew","noteSave","noteDelete","noteCopy","noteReload","notesLogout","noteBackup","noteImport"]) $(id).disabled = active;
  }
  function scheduleSave() {
    clearTimer();
    if (!conflict) timer = setTimeout(() => { timer=null; void saveNote(); }, 1200);
  }
  function changed() {
    if (!current || !user) return;
    dirty = true;
    editVersion++;
    if (!conflict) {
      message("noteSaveStatus", "Unsaved changes…");
      scheduleSave();
    }
  }
  controls.forEach(id => $(id).addEventListener("input", changed));

  async function saveNote(force = false) {
    clearTimer();
    if (!user || !current) return false;
    if (saveTask) return saveTask;
    if (conflict) return false;
    if (!dirty && current.revision && !force) return true;
    const snapshot = draft(), note = current, activeEpoch = epoch, activeEdit = editVersion;
    const ownerId = user.id;
    let task;
    task = (async () => {
      message("noteSaveStatus", "Saving…");
      try {
        let response;
        if (note.revision == null) {
          response = await client.from("raph_notes").insert({id:note.id, owner_id:ownerId, ...snapshot}).select(columns).single();
          if (response.error?.code === "23505") {
            // An earlier insert may have succeeded before the connection dropped.
            const existing = await client.from("raph_notes").select(columns).eq("id",note.id).maybeSingle();
            if (!existing.error && existing.data && ["title","category","body"].every(field => existing.data[field] === snapshot[field])) response = existing;
            else { if (activeEpoch === epoch) { setConflict(true); message("noteSaveStatus","This draft's ID already exists. Save as a new copy.","error"); } return false; }
          }
        } else {
          response = await client.from("raph_notes").update(snapshot)
            .eq("id",note.id).eq("revision",note.revision).select(columns).maybeSingle();
        }
        if (response.error) throw response.error;
        if (activeEpoch !== epoch || current?.id !== note.id) return false;
        if (!response.data) {
          dirty = true;
          setConflict(true);
          message("noteSaveStatus","This note changed or was deleted on another device. Save a copy or reload.","error");
          return false;
        }
        refreshSequence++;
        current = response.data;
        storeRow(response.data);
        dirty = editVersion !== activeEdit;
        if (dirty) {
          message("noteSaveStatus", "More changes pending…");
          scheduleSave();
        } else {
          message("noteSaveStatus", "Saved to cloud · " + formatDate(response.data.updated_at), "success");
          message("notesGlobalMessage", "Saved to cloud", "success");
        }
        return true;
      } catch (error) {
        if (activeEpoch === epoch) {
          dirty = true;
          message("noteSaveStatus","Save failed. Your draft is still here; reconnect and press Save now.","error");
        }
        return false;
      }
    })();
    saveTask = task;
    try { return await task; } finally { if (saveTask === task) saveTask = null; }
  }

  async function flushDraft() {
    clearTimer();
    if (saveTask && !(await saveTask)) return false;
    while (dirty && !conflict) {
      if (!(await saveNote())) return false;
    }
    return !dirty && !conflict;
  }
  async function canLeaveDraft() {
    if (!current || (!dirty && !saveTask)) return true;
    if (await flushDraft()) return true;
    return window.confirm("Your recent changes have not been saved to the cloud. Discard them?");
  }
  async function selectNote(id) {
    if (!user || transitioning || (current?.id === id)) return;
    setTransition(true);
    try {
      if (!(await canLeaveDraft())) return;
      const note = notes.find(row => row.id === id);
      if (note) setEditor(note);
    } finally { setTransition(false); }
  }
  $("noteNew").addEventListener("click", async () => {
    if (!user || transitioning) return;
    setTransition(true);
    try {
      if (!(await canLeaveDraft())) return;
      setEditor({id:crypto.randomUUID(), title:"", category:"Ideas", body:"", revision:null});
      $("noteTitle").focus();
    } finally { setTransition(false); }
  });
  $("noteSave").addEventListener("click", () => { void saveNote(true); });
  $("noteCopy").addEventListener("click", async () => {
    if (!current || transitioning) return;
    const copy = draft();
    setEditor({id:crypto.randomUUID(), ...copy, revision:null});
    dirty = true;
    await saveNote(true);
  });
  $("noteReload").addEventListener("click", async () => {
    if (!current || transitioning || !window.confirm("Discard your local draft and load the latest cloud version?")) return;
    setTransition(true);
    const activeEpoch = epoch, id = current.id;
    try {
      const {data,error} = await client.from("raph_notes").select(columns).eq("id",id).maybeSingle();
      if (error) throw error;
      if (activeEpoch !== epoch) return;
      if (data) { storeRow(data); setEditor(data); }
      else { notes = notes.filter(note => note.id !== id); setEditor(null); }
    } catch (error) {
      message("noteSaveStatus","Could not reload. Your draft has not been discarded.","error");
    } finally { setTransition(false); }
  });
  $("noteDelete").addEventListener("click", async () => {
    if (!current || transitioning || !window.confirm("Delete this note? This removes the saved note from all your devices.")) return;
    setTransition(true);
    clearTimer();
    const activeEpoch = epoch;
    try {
      if (saveTask) await saveTask;
      clearTimer();
      if (activeEpoch !== epoch || !current) return;
      if (current.revision == null) { setEditor(null); return; }
      const id = current.id;
      const {data,error} = await client.from("raph_notes").delete().eq("id",id).eq("revision",current.revision).select("id").maybeSingle();
      if (error) throw error;
      if (activeEpoch !== epoch) return;
      if (!data) {
        setConflict(true);
        message("noteSaveStatus","The note was changed or deleted on another device. Reload it first.","error");
        return;
      }
      refreshSequence++;
      notes = notes.filter(note => note.id !== id);
      setEditor(null);
      message("notesGlobalMessage","Note deleted.","success");
    } catch(error) { if(activeEpoch === epoch) message("noteSaveStatus","Delete failed. Try again.","error"); }
    finally { setTransition(false); }
  });

  function basename(name) {
    return String(name || "note").replace(/[<>:"/\\|?*\u0000-\u001f]/g,"_").replace(/\.+$/,"").slice(0,100) || "note";
  }
  function downloadFile(text,mime,name) {
    const url = URL.createObjectURL(new Blob([text],{type:mime}));
    const link = document.createElement("a");
    link.href=url; link.download=name;
    document.body.append(link);
    link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  $("noteTxt").addEventListener("click", () => {
    if (!current) return;
    const d=draft();
    downloadFile(d.title+"\nCategory: "+d.category+"\n\n"+d.body,"text/plain;charset=utf-8",basename(d.title)+".txt");
  });
  $("notePdf").addEventListener("click", () => {
    if (!current) return;
    const d = draft();
    const popup = window.open("", "_blank");
    if (!popup) { message("noteSaveStatus","Allow the print pop-up to save as PDF.","error"); return; }
    popup.opener = null;
    popup.document.open();
    popup.document.write('<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><title>Raphtronics Note</title><style>@page{margin:18mm}body{font:16px/1.6 system-ui,sans-serif;color:#18253a;margin:24px;overflow-wrap:anywhere}h1{font-size:26px;line-height:1.2;margin:0 0 10px}p{color:#53657a;margin:0 0 18px}.note{white-space:pre-wrap;word-break:break-word}@media print{body{margin:0}}</style></head><body><h1 id="title"></h1><p id="meta"></p><div id="body" class="note"></div></body></html>');
    popup.document.close();
    popup.document.title = d.title;
    popup.document.getElementById("title").textContent = d.title;
    popup.document.getElementById("meta").textContent = "Category: "+d.category;
    popup.document.getElementById("body").textContent = d.body;
    popup.focus();
    setTimeout(() => { if(!popup.closed) popup.print(); }, 200);
  });
  $("noteBackup").addEventListener("click", async () => {
    if (!user || transitioning) return;
    setTransition(true);
    try {
      if (!await flushDraft()) { message("notesGlobalMessage","Save or resolve the current draft before exporting all notes.","error"); return; }
      if (!await syncNotes()) return;
      const data = {format:"raphtronics-hub-notes",version:1,notes:notes.map(({title,category,body})=>({title,category,body}))};
      downloadFile(JSON.stringify(data,null,2),"application/json","raphtronics-notes-backup-"+new Date().toISOString().slice(0,10)+".json");
      message("notesGlobalMessage","Backup exported. Keep it private; it contains your notes as plain text.","success");
    } finally { setTransition(false); }
  });
  $("noteImport").addEventListener("click", () => $("noteImportFile").click());
  $("noteImportFile").addEventListener("change", async () => {
    const file = $("noteImportFile").files?.[0];
    $("noteImportFile").value = "";
    if (!file || !user || transitioning) return;
    const activeEpoch = epoch;
    setTransition(true);
    try {
      if (!await flushDraft()) throw new Error("Finish saving the current draft first.");
      if(file.size > 5*1024*1024) throw new Error("Backup must be 5 MB or smaller.");
      const data = JSON.parse(await file.text());
      if(data.format !== "raphtronics-hub-notes" || data.version !== 1 || !Array.isArray(data.notes) || data.notes.length < 1 || data.notes.length > 200) {
        throw new Error("Choose a Raphtronics backup with 1–200 notes.");
      }
      const rows = data.notes.map(note => {
        if(!note || typeof note.title!=="string" || typeof note.category!=="string" || typeof note.body!=="string" || !note.title.trim() || [...note.title].length>150 || [...note.category].length>80 || [...note.body].length>100000) throw new Error("A note in the backup is invalid.");
        return {owner_id:user.id,title:note.title,category:note.category,body:note.body};
      });
      if (activeEpoch !== epoch || !window.confirm("Import "+rows.length+" notes as new copies? Existing notes will not be replaced.")) return;
      const {error} = await client.from("raph_notes").insert(rows);
      if(error) throw error;
      if(activeEpoch !== epoch) return;
      await syncNotes();
      message("notesGlobalMessage","Imported "+rows.length+" notes as new copies.","success");
    } catch(error) { if(activeEpoch===epoch) message("notesGlobalMessage","Import failed: "+(error.message || "Invalid backup or connection error"),"error"); }
    finally { setTransition(false); }
  });

  $("notesLogout").addEventListener("click", async () => {
    if (!user || transitioning) return;
    setTransition(true);
    try {
      if (!await canLeaveDraft()) return;
      const {error} = await client.auth.signOut({scope:"local"});
      if (error) throw error;
      applySession(null);
    } catch(error) { message("notesGlobalMessage","Could not sign out. Try again.","error"); }
    finally { setTransition(false); }
  });
  window.addEventListener("beforeunload", event => {
    if (dirty || saveTask) { event.preventDefault(); event.returnValue = ""; }
  });
})();
