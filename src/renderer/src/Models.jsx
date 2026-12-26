import React, { useEffect, useState } from "react";
import { call, gb } from "./api.js";
import { go } from "./useRoute.js";

// Each doubling of memory takes the same width, so the 4 GB and 8 GB marks
// get as much room as the large ones.
const SCALE_FROM_GB = 2;
const SCALE_TO_GB = 32;
const pct = (value) => {
  const at = Math.log2(Math.max(value, SCALE_FROM_GB) / SCALE_FROM_GB) / Math.log2(SCALE_TO_GB / SCALE_FROM_GB);
  return `${Math.min(100, at * 100)}%`;
};

// The signature of this screen: the computer's memory drawn as a ruler, with
// each model standing where it starts to fit.
function FitRuler({ info, models }) {
  // A "16 GB" computer reports about 15.4, so the lit part is drawn to the
  // round number and its mark sits exactly on the end.
  return (
    <figure className="ruler" aria-label={`This computer has ${info.ramGb} GB of memory`}>
      <div className="ruler__track">
        <div className="ruler__have" style={{ "--to": pct(Math.ceil(info.ramGb)) }} />
        {models.map((model) => (
          <span key={model.id} className="ruler__mark" data-fit={model.fit} style={{ "--at": pct(model.ramLabelGb) }} />
        ))}
      </div>
      <ol className="ruler__scale">
        {models.map((model) => (
          <li key={model.id} data-fit={model.fit} style={{ "--at": pct(model.ramLabelGb) }}>
            <span className="num">{model.ramLabelGb}<span className="ruler__unit"> GB</span></span>
            <span>{model.tier}</span>
          </li>
        ))}
      </ol>
      <figcaption>
        <span className="ruler__you num">{info.ramGb} GB</span> of memory in this computer. A model fits when its mark is inside the lit part; the best one for this computer is marked.
      </figcaption>
    </figure>
  );
}

function ModelRow({ model, info, engine, failure, refresh, clearFailure }) {
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState(null);
  const inUse = engine.modelId === model.id && engine.state !== "stopped" && engine.state !== "error";
  const starting = inUse && engine.state !== "ready";
  const tooBig = model.fit === "too-big";
  const noSpace = info.freeDiskGb !== null && info.freeDiskGb * 1e9 < model.sizeBytes * 1.1;

  const act = async (method, params) => {
    setBusy(true);
    setError(null);
    try {
      await call(method, params);
      await refresh();
      return true;
    } catch (problem) {
      setError(problem.message);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const download = () => {
    clearFailure(model.id);
    act("models.download", { id: model.id });
  };
  const use = async () => {
    if (await act("engine.start", { modelId: model.id })) go("/chat");
  };

  const progress = model.progress;
  const done = progress?.total ? Math.min(1, progress.received / progress.total) : 0;
  const message = error || (failure && !failure.cancelled ? failure.message : null);

  return (
    <li className="model" data-fit={model.fit}>
      <div className="model__what">
        <h2>{model.name}</h2>
        <p className="model__tags">
          <span>{model.tier}</span>
          {model.fit === "recommended" && <span className="model__best">Best for this computer</span>}
          {tooBig && <span>Needs {model.ramLabelGb} GB of memory</span>}
          {model.fit === "slow" && <span>Runs here, but slowly</span>}
        </p>
        <p className="model__about">{model.about}</p>
      </div>
      <p className="model__size num">{gb(model.sizeBytes)}</p>
      <div className="model__do">
        {model.status === "downloading" ? (
          <>
            <div className="progress" role="progressbar" aria-label={`Downloading ${model.name}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(done * 100)}>
              <div className="progress__fill" style={{ "--done": done }} />
            </div>
            <p className="model__note num">{gb(progress?.received || 0)} of {gb(progress?.total || model.sizeBytes)}</p>
            <button type="button" className="btn btn--quiet" onClick={() => act("models.cancel", { id: model.id })}>Pause</button>
          </>
        ) : model.status === "installed" ? (
          confirming ? (
            <div className="model__confirm" role="group" aria-label={`Remove ${model.name}?`}>
              <span>Remove the downloaded file?</span>
              <button type="button" className="btn btn--danger" disabled={busy} onClick={() => act("models.remove", { id: model.id }).then(() => setConfirming(false))}>Remove</button>
              <button type="button" className="btn btn--quiet" onClick={() => setConfirming(false)}>Keep</button>
            </div>
          ) : (
            <>
              {inUse && !starting ? (
                <a className="btn btn--primary" href="#/chat">Open chat</a>
              ) : (
                <button type="button" className="btn btn--primary" disabled={busy || starting} onClick={use}>
                  {starting ? "Starting…" : "Use this model"}
                </button>
              )}
              <button type="button" className="btn btn--quiet" onClick={() => setConfirming(true)}>Remove</button>
            </>
          )
        ) : (
          <button type="button" className={`btn ${model.fit === "recommended" ? "btn--primary" : "btn--quiet"}`} disabled={busy || tooBig || noSpace} onClick={download}>
            {failure?.cancelled ? "Continue download" : "Download"}
          </button>
        )}
        {model.status === "missing" && noSpace && !tooBig && <p className="model__note">Not enough free space on this disk.</p>}
      </div>
      {message && (
        <p className="model__error" role="alert">
          {message}
        </p>
      )}
    </li>
  );
}

export default function Models({ info, models, engine, failures, refresh, clearFailure }) {
  if (!info || !models) {
    return (
      <main className="models" aria-busy="true" aria-label="Checking this computer">
        <div className="skeleton skeleton--head" />
        <div className="skeleton skeleton--block" />
        <div className="skeleton skeleton--row" />
        <div className="skeleton skeleton--row" />
      </main>
    );
  }
  const anyInstalled = models.some((model) => model.status === "installed");

  return (
    <main className="models">
      <header className="models__head">
        <h1>{anyInstalled ? "Models on this computer" : "Choose a model for this computer"}</h1>
        <p className="lead">The model is downloaded once and then runs here, with no usage limits. Your chats stay on this computer.</p>
      </header>

      {!info.supported && (
        <p className="notice" role="alert">
          This computer has {info.ramGb} GB of memory. COID AI needs at least {info.minRamGb} GB to run a model.
        </p>
      )}

      <section className="machine" aria-label="This computer">
        <FitRuler info={info} models={models} />
        <dl className="facts">
          <div>
            <dt>Processor</dt>
            <dd>{info.cpu}</dd>
          </div>
          <div>
            <dt>Graphics</dt>
            <dd>{info.gpu ? `${info.gpu.name}${info.gpu.shared ? "" : `, ${info.gpu.vramGb} GB`}${info.gpu.usable === false ? " (not in use)" : ""}` : "No separate graphics card found"}</dd>
          </div>
          <div>
            <dt>Free disk space</dt>
            <dd className="num">{info.freeDiskGb === null ? "Unknown" : `${info.freeDiskGb} GB`}</dd>
          </div>
        </dl>
      </section>

      {info.cardNote && <p className="notice" role="status">{info.cardNote}</p>}

      {engine.state === "error" && (
        <p className="notice" role="alert">
          The model could not start. {engine.message}
        </p>
      )}

      <ul className="modellist">
        {models.map((model) => (
          <ModelRow key={model.id} model={model} info={info} engine={engine} failure={failures[model.id]} refresh={refresh} clearFailure={clearFailure} />
        ))}
      </ul>
      <Versions version={info.version} />
      <Storage platform={info.platform} />
    </main>
  );
}

function Versions({ version }) {
  return (
    <section className="storage" aria-labelledby="versions-title">
      <h2 id="versions-title">New versions</h2>
      <p>
        {version && <>This is version <span className="num">{version}</span>. </>}
        Once a day the app asks our server for the newest version number. Nothing about you or your chats is sent.
        Our server sees your internet address, as any website does.
      </p>
    </section>
  );
}

const AFTER = {
  win32: "To remove the app itself, uninstall COID AI from Windows Settings; that also removes all of this.",
  darwin: "Then move COID AI from Applications to the Trash to remove the app itself.",
  linux: "Then remove the COID AI app itself the way you installed it.",
};

function Storage({ platform }) {
  const [usage, setUsage] = useState(null);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState(null);
  useEffect(() => {
    call("data.usage").then(setUsage, () => {});
  }, []);
  if (!usage) return null;
  const bytes = usage.modelBytes + usage.runnerBytes;
  const remove = () => call("data.clear", { confirm: "remove everything" }).catch((problem) => setError(problem.message));
  return (
    <section className="storage" aria-labelledby="storage-title">
      <h2 id="storage-title">Remove everything</h2>
      <p>
        Models and the program that runs them use <span className="num">{bytes ? gb(bytes) : "no space"}</span> on this computer.
        Removing everything deletes them, your chats, connectors and settings, then closes COID AI. {AFTER[platform] || AFTER.linux}
      </p>
      {error && <p className="model__error" role="alert">{error}</p>}
      {confirming ? (
        <div className="model__confirm" role="group" aria-label="Remove everything?">
          <span>This cannot be undone.</span>
          <button type="button" className="btn btn--danger" onClick={remove}>Remove everything</button>
          <button type="button" className="btn btn--quiet" onClick={() => setConfirming(false)}>Keep</button>
        </div>
      ) : (
        <button type="button" className="btn btn--quiet" onClick={() => setConfirming(true)}>Remove everything…</button>
      )}
    </section>
  );
}
