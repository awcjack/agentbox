function projectRows(value) {
  const id = (name) => typeof name === "string" && name.length > 0;
  if (!Array.isArray(value?.servers) || !value.servers.every(id) || !Array.isArray(value.hidden)) {
    throw new Error("Invalid project MCP response");
  }
  const rows = new Map(value.servers.map((server) => [server, { configured: true, all: false, names: "" }]));
  // Saved entries may outlive a managed server configuration. Do not drop them
  // from the next write unless the user explicitly clears them.
  for (const entry of value.hidden) {
    if (!id(entry?.server) || (entry.tools !== null && (!Array.isArray(entry.tools) || !entry.tools.length || !entry.tools.every(id)))) {
      throw new Error("Invalid project MCP response");
    }
    rows.set(entry.server, {
      configured: rows.has(entry.server),
      all: entry.tools === null,
      names: entry.tools?.join("\n") ?? "",
    });
  }
  return rows;
}

function hiddenEntries(rows) {
  const hidden = [];
  for (const [server, { checkbox, textarea }] of rows) {
    const tools = checkbox.checked ? null : [...new Set(textarea.value.split(/\r?\n/).filter(Boolean))];
    if (tools === null || tools.length) hidden.push({ server, tools });
  }
  return hidden;
}

export function mountProjectMcp($, { request, onUnauthorized, restoreFocus }) {
  const dialog = $("project-mcp-dialog"), form = $("project-mcp-form"), list = $("project-mcp-servers");
  const status = $("project-mcp-status"), errorNote = $("project-mcp-error");
  const dismiss = $("close-project-mcp"), reset = $("reset-project-mcp"), save = $("save-project-mcp");
  const create = (tag) => list.ownerDocument.createElement(tag);
  let target = null, rows = new Map(), loaded = false, saving = false;

  function updateControls() {
    const editable = Boolean(loaded && rows.size && !saving);
    save.disabled = reset.disabled = !editable;
    dismiss.disabled = saving;
    for (const { checkbox, textarea } of rows.values()) {
      checkbox.disabled = !editable;
      textarea.disabled = !editable || checkbox.checked;
    }
  }
  function showError(message) {
    errorNote.textContent = message;
    errorNote.hidden = !message;
  }
  function accept(value, message) {
    const data = projectRows(value);
    list.replaceChildren(); rows.clear();
    for (const [server, { configured, all, names }] of data) {
      const group = create("fieldset"), legend = create("legend");
      legend.textContent = configured ? server : `${server} (saved entry)`;
      const allLabel = create("label"), checkbox = create("input");
      allLabel.className = "project-mcp-hide-all";
      checkbox.type = "checkbox"; checkbox.checked = all;
      checkbox.addEventListener("change", updateControls);
      allLabel.append(checkbox, "Hide all tools");
      const namesLabel = create("label"), textarea = create("textarea");
      textarea.rows = 3; textarea.value = names; textarea.spellcheck = false;
      textarea.setAttribute("autocapitalize", "off");
      textarea.setAttribute("autocomplete", "off");
      textarea.setAttribute("aria-describedby", "project-mcp-names-help");
      namesLabel.append("Hide these tool names", textarea);
      group.append(legend, allLabel, namesLabel); list.append(group);
      rows.set(server, { checkbox, textarea });
    }
    loaded = true;
    status.textContent = message || (rows.size ? "" : "No MCP servers or saved hide entries for this project.");
  }
  function close({ focus = false } = {}) {
    const previous = target;
    target = null;
    previous?.authSignal.removeEventListener("abort", close);
    previous?.controller.abort();
    if (dialog.open) dialog.close();
    loaded = saving = false;
    rows.clear(); list.replaceChildren();
    $("project-mcp-profile").textContent = status.textContent = "";
    showError(""); updateControls();
    if (focus && previous) restoreFocus(previous.trigger);
  }
  const current = (own) => target === own && dialog.open && !own.authSignal.aborted;

  async function open(profile, { authSignal, trigger }) {
    if (authSignal.aborted || saving) return;
    close();
    const controller = new AbortController();
    const own = { profile, authSignal, controller, trigger, url: `/v1/project-mcp?profile=${encodeURIComponent(profile)}` };
    target = own;
    authSignal.addEventListener("abort", close, { once: true });
    $("project-mcp-profile").textContent = profile;
    status.textContent = "Loading MCP visibility…";
    dialog.showModal();
    try {
      const value = await request(own.url, { signal: controller.signal });
      if (current(own)) accept(value);
    } catch (error) {
      if (!current(own)) return;
      status.textContent = "";
      if (error.status === 401) onUnauthorized(error);
      else showError(error.status === 403 ? "Your token cannot view this project's MCP visibility."
        : `Could not load MCP visibility. ${error.message || ""} Close and reopen to try again.`);
    } finally { if (current(own)) updateControls(); }
  }

  dismiss.addEventListener("click", () => { if (!saving) close({ focus: true }); });
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    if (!saving) close({ focus: true });
  });
  reset.addEventListener("click", () => {
    if (!loaded || saving) return;
    for (const { checkbox, textarea } of rows.values()) {
      checkbox.checked = false;
      textarea.value = "";
    }
    showError(""); status.textContent = "Selections cleared. Save to remove all saved hide entries.";
    updateControls();
  });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const own = target;
    if (!own || !current(own) || !loaded || saving || !rows.size) return;
    const hidden = hiddenEntries(rows);
    saving = true; showError(""); status.textContent = "Saving MCP visibility…"; updateControls();
    try {
      const value = await request(own.url, { method: "PUT", body: { hidden }, signal: own.controller.signal });
      if (current(own)) accept(value, "Saved for future Pi processes.");
    } catch (error) {
      if (!current(own)) return;
      status.textContent = "";
      if (error.status === 401) onUnauthorized(error);
      else if (error.status === 403) {
        loaded = false;
        showError("Your token cannot save this project's MCP visibility. No changes were saved.");
      } else if (!error.status || error.status >= 500) {
        loaded = false;
        showError("Could not confirm the save. Close and reopen to check what was saved.");
      } else showError(error.message || "Could not save MCP visibility.");
    } finally {
      if (current(own)) { saving = false; updateControls(); }
    }
  });

  return { open, syncProfiles: (profiles, filter) => {
    if (target && (!profiles.includes(target.profile) || (filter && filter !== target.profile))) close();
  } };
}
