let nations;
let localid;
let currentNation;
let endorsing = false;

const loaderCollapse = new bootstrap.Collapse(
  document.querySelector("#loaderCollapse"),
  { toggle: false }
);
const endorserCollapse = new bootstrap.Collapse(
  document.querySelector("#endorserCollapse"),
  { toggle: false }
);

const params = new URL(window.location).searchParams;

disableSubmit();

if (params.has("nation")) {
  document.querySelector("#nation").value = params.get("nation");
} else if (params.has("region")) {
  document.querySelector("#region").value = params.get("region");
}

document.querySelector("#sort-new").checked = params.get("reverse") === "true";
document.querySelector("#sort-old").checked = params.get("reverse") !== "true";

async function init() {
  try {
    [currentNation, localid] = await throttledGetLocalId();
  } catch (e) {
    log("error", "Could not read your nation. Log in, then reload this page.");
    return;
  }

  enableSubmit();

  if (
    !params.has("nation") &&
    !params.has("region") &&
    params.has("nations")
  ) {
    let sep = params.get("separator") || ",";
    document.querySelector("#nations").value = params.get("nations");
    document.querySelector("#separator").value = sep;
    loadManual(params.get("nations"), sep);
  }
}

// The request on page load is not triggered by a click, so it counts as
// automatic: keep at least 6 seconds between them, across all tabs.
function throttledGetLocalId() {
  return navigator.locks.request("applesauce-init", async () => {
    const { lastInit = 0 } = await chrome.storage.local.get("lastInit");
    const wait = Math.min(lastInit + 6000 - Date.now(), 6000);
    if (wait > 0) {
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
    await chrome.storage.local.set({ lastInit: Date.now() });
    return getLocalId();
  });
}

// HTML site requests (localid and endorsing only)
async function fetchNS(pathname, { userclick } = {}) {
  let resource = new URL(pathname, "https://www.nationstates.net");

  // Chromium drops the User-Agent header, so the script rules require a
  // "script" URL parameter. userAgent is set in loader.js.
  resource.searchParams.append("script", userAgent);
  if (userclick) {
    resource.searchParams.append("userclick", userclick);
  }

  const response = await fetch(resource);
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }

  return response.text();
}

// Official API, used for all lookups
async function fetchAPI(query) {
  const resource = new URL("https://www.nationstates.net/cgi-bin/api.cgi");
  resource.search = new URLSearchParams({ ...query, script: userAgent });

  const response = await fetch(resource);
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }

  return new DOMParser().parseFromString(await response.text(), "text/xml");
}

function toId(name) {
  return name.trim().replaceAll(" ", "_").toLowerCase();
}

async function getLocalId() {
  const text = await fetchNS("/template-overall=none/page=create_region");

  return [
    text.match(/(?<=<span class="nnameblock">).*(?=<\/span>)/g)[0],
    text.match(/(?<=<input type="hidden" name="localid" value=").*(?=">)/g)[0],
  ];
}

function load(id, nats = []) {
  if (nats?.length) {
    nations = nats;
    localid = id;

    loaderCollapse.hide();
    endorserCollapse.show();

    document.querySelector("#endorse").disabled = endorsing;

    log("success", `Loaded ${nations.length} nations.`);
  } else {
    log("error", `Could not load nations: no nations entered.`);
  }
}

async function loadNation(nation, reverse = false) {
  await lookup(() => getNationCross(toId(nation)), nation, reverse);
}

async function loadRegion(region, reverse = false) {
  await lookup(() => getRegionCross(toId(region)), region, reverse);
}

async function lookup(getNations, input, reverse) {
  if (!input.trim()) {
    return;
  }

  disableSubmit();

  try {
    let nats = await getNations();
    nats = nats.filter((n) => toId(n) !== toId(currentNation));
    load(localid, reverse ? nats.reverse() : nats);
  } catch (e) {
    log("error", `Could not load nations: ${e.message}`);
  }

  enableSubmit();
}

async function getNationCross(nation) {
  const doc = await fetchAPI({ nation, q: "endorsements" });
  const endorsements = doc.querySelector("ENDORSEMENTS").textContent;

  return [nation, ...endorsements.split(",").filter(Boolean)];
}

// every WA nation in the region: recent admissions first, then everyone else
async function getRegionCross(region) {
  const members = await fetchAPI({ region, q: "wanations" });
  const list = members.querySelector("UNNATIONS, WANATIONS");
  if (!list) {
    throw new Error("no member list in the API response");
  }
  const all = list.textContent.split(/[,:]/).filter(Boolean);

  const doc = await fetchAPI({
    q: "happenings",
    view: `region.${region}`,
    filter: "member",
    limit: "200",
  });

  let processed = new Set();
  let admitted = [];

  // newest first, so only each nation's latest membership change counts
  doc.querySelectorAll("EVENT TEXT").forEach((event) => {
    const text = event.textContent;
    const nation = text.match(/@@(.+?)@@/)?.[1];

    if (!nation || processed.has(nation)) {
      return;
    }

    if (text.includes("resigned from the World Assembly")) {
      processed.add(nation);
    } else if (text.includes("was admitted to the World Assembly")) {
      admitted.push(nation);
      processed.add(nation);
    }
  });

  const current = new Set(all);
  const recent = admitted.filter((n) => current.has(n));
  const seen = new Set(recent);

  return [...recent, ...all.filter((n) => !seen.has(n))];
}

async function loadManual(nats, sep = ",", reverse = false) {
  if (!nats) {
    return false;
  }

  disableSubmit();

  nats = nats.split(sep).map((item) => item.trim());

  nats = nats.filter(
    (n) => n.replaceAll("_", " ").toLowerCase() !== currentNation.toLowerCase()
  );

  load(localid, reverse ? nats.reverse() : nats);

  enableSubmit();
}

function disableSubmit() {
  document.querySelector("#manualSubmit").disabled = true;
  document.querySelector("#nationSubmit").disabled = true;
  document.querySelector("#regionSubmit").disabled = true;
}

function enableSubmit() {
  document.querySelector("#manualSubmit").disabled = false;
  document.querySelector("#nationSubmit").disabled = false;
  document.querySelector("#regionSubmit").disabled = false;
}

document.querySelector("#endorse").addEventListener("click", () => {
  const userclick = Date.now();

  if (endorsing) {
    return;
  }

  if (!nations?.length) {
    completeEndorsements();
    return;
  }

  // ifAvailable: if another Applesauce tab is mid-request, drop this click
  // instead of queueing it (the rules forbid queued requests)
  navigator.locks.request(
    "applesauce-endorse",
    { ifAvailable: true },
    async (lock) => {
      if (!lock) {
        log("info", "Another tab is still endorsing. Click again.");
        return;
      }
      await endorse(nations[0], localid, userclick);
    }
  );
});

// holding Enter must not produce repeated clicks
document.querySelector("#endorse").addEventListener("keydown", (e) => {
  if (e.repeat) {
    e.preventDefault();
  }
});

document.querySelector("#save").addEventListener("click", saveProgress);

async function endorse(nation, localid, userclick) {
  const button = document.querySelector("#endorse");
  const list = nations;
  endorsing = true;
  button.disabled = true;

  const data = new URLSearchParams({
    nation: toId(nation),
    localid: localid,
    action: "endorse",
  });

  let text;
  try {
    text = await fetchNS(`/cgi-bin/endorse.cgi?${data}`, { userclick });
  } catch (e) {
    log("error", `${nation}: ${e.message}. Reload the page to continue.`);
    return;
  }

  endorsing = false;
  button.disabled = false;

  let error = text.match(/(?<=<p class="error">\n).*(?=\n<p>)/gms);
  if (error) {
    log("error", `${nation}: ${error}`);
  } else {
    log("success", `${nation}`);
  }

  // a new list may have been loaded while we waited
  if (nations === list) {
    nations.shift();
    if (!nations.length) {
      completeEndorsements();
    }
  }
}

function log(type, text) {
  let typeClass = "text-info";

  switch (type) {
    case "success":
      typeClass = "text-success";
      break;
    case "error":
      typeClass = "text-danger";
      break;
  }

  let label = document.createElement("span");
  label.classList.add(typeClass);
  label.textContent = `[${type}]`;

  let container = document.createElement("samp");
  container.append(label);
  container.append(document.createTextNode(" " + text));
  container.append(document.createElement("br"));

  document.querySelector("#log").prepend(container);
}

function saveProgress() {
  document.querySelector("#save").classList.add("disabled");
  let url = new URL(window.location.origin + window.location.pathname);
  if (nations?.length > 0) {
    url.searchParams.append("nations", nations);
    url.searchParams.append("separator", ",");
  }
  navigator.clipboard.writeText(url).then(() => {
    let orig = document.querySelector("#save").textContent;
    document.querySelector("#save").textContent = "Copied!";
    setTimeout(() => {
      document.querySelector("#save").textContent = orig;
      document.querySelector("#save").classList.remove("disabled");
    }, 1000);
  });
}

function completeEndorsements() {
  log("info", `Endorsements completed.`);
  document.querySelector("#endorse").disabled = true;
  nations = localid = undefined;
}

document.querySelector("#manualSubmit").addEventListener("click", submitManual);
document.querySelector("#nations").addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    document.querySelector("#nations").blur();
    document.querySelector("#manualSubmit").click();
  }
});

function submitManual() {
  let nats = document.querySelector("#nations").value;
  let sep = document.querySelector("#separator").value;

  if (sep) {
    loadManual(nats, sep);
  } else {
    loadManual(nats);
  }
}

document.querySelector("#nationSubmit").addEventListener("click", submitNation);
document.querySelector("#nation").addEventListener("keyup", (e) => {
  if (e.key === "Enter") {
    document.querySelector("#nation").blur();
    document.querySelector("#nationSubmit").click();
  }
});

function submitNation() {
  loadNation(
    document.querySelector("#nation").value,
    document.querySelector("input[name='order']:checked").value === "new"
  );
}

document.querySelector("#regionSubmit").addEventListener("click", submitRegion);
document.querySelector("#region").addEventListener("keyup", (e) => {
  if (e.key === "Enter") {
    document.querySelector("#region").blur();
    document.querySelector("#regionSubmit").click();
  }
});

function submitRegion() {
  loadRegion(
    document.querySelector("#region").value,
    document.querySelector("input[name='order']:checked").value === "old"
  );
}

init();

let checking = false;
function automatic() {
    if(document.getElementById("automatic").checked && !document.querySelector("#endorse").disabled && !checking && !endorsing) {
        checking = true;
        setTimeout(()=>{
            if(!endorsing) document.querySelector("#endorse").click();
            checking = false;
        }, 10); //10 ms cooldown
    }
    requestAnimationFrame(automatic);
}
automatic();