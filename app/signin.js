// Messenger's front page is an advert with a small sign-in box. Inside Keepbird only the
// box is shown, on a plain dark card. It changes looks only and never reads what's typed.
// Any other page (wrong password, codes, your chats) is left exactly as Messenger made it.
(() => {
  if (top !== window || !/(^|\.)messenger\.com$/.test(location.hostname) || location.pathname !== "/") return;
  const tidy = () => {
    const pass = document.querySelector('form input[type="password"]'), form = pass && pass.form;
    if (!form || document.getElementById("kb-signin")) return !!form;
    const s = document.createElement("style"); s.id = "kb-signin";
    s.textContent = `
      html,body{background:#1f1f1f!important;min-height:0!important;height:100%!important;overflow:auto!important}
      .kb-up{display:block!important;position:static!important;transform:none!important;width:auto!important;max-width:none!important;min-height:0!important;height:auto!important;margin:0!important;padding:0!important;background:none!important;border:0!important;float:none!important}
      .kb-off{display:none!important}
      form.kb-form{box-sizing:border-box!important;width:360px!important;max-width:calc(100vw - 32px)!important;margin:max(24px,calc(50vh - 220px)) auto 24px!important;padding:28px!important;background:#2b2c2e!important;border-radius:16px!important;color:#e4e6eb!important;font-family:"Segoe UI",sans-serif!important}
      form.kb-form::before{content:"Sign in to Messenger";display:block;font-size:22px;font-weight:700;line-height:28px;margin-bottom:4px}
      form.kb-form .kb-note{font-size:14px;line-height:20px;color:#b0b3b8;margin-bottom:18px}
      form.kb-form input:not([type=checkbox]):not([type=hidden]){box-sizing:border-box!important;width:100%!important;max-width:none!important;height:44px!important;margin:0 0 10px!important;padding:0 14px!important;background:#3a3b3c!important;color:#e4e6eb!important;border:1px solid transparent!important;border-radius:10px!important;font-size:15px!important}
      form.kb-form input:focus{border-color:#2e89ff!important;outline:0!important}
      form.kb-form button{min-height:40px!important;border-radius:10px!important}form.kb-form button[type=submit],form.kb-form button[name=login]{width:100%!important;background:#0a7cff!important;color:#fff!important;margin:4px 0 12px!important}
      form.kb-form input::placeholder{color:#b0b3b8!important;opacity:1!important}form.kb-form label,form.kb-form label *{color:#e4e6eb!important}form.kb-form *{box-sizing:border-box!important}form.kb-form .kb-row{display:flex!important;padding:0!important;margin:0!important;width:100%!important;flex-direction:column!important;align-items:stretch!important;gap:0!important;height:auto!important}form.kb-form .kb-row>*{width:100%!important;max-width:none!important;margin-left:0!important;margin-right:0!important;padding-left:0!important;padding-right:0!important;text-align:center!important;white-space:nowrap}form.kb-form .kb-row>:not(button):not(:has(button)){font-size:14px!important;color:#75b6ff!important}form.kb-form .kb-row>:not(button):not(:has(button)) *{font-size:14px!important;color:#75b6ff!important}form.kb-form a{color:#75b6ff!important}`;
    (document.head || document.documentElement).append(s);
    form.classList.add("kb-form"); const note = document.createElement("div"); note.className = "kb-note"; note.textContent = "You only do this once. Tick \u201cKeep me signed in\u201d."; form.prepend(note);
    // the button and "Forgot password?" under each other
    let row = form.querySelector('button[type="submit"],button[name="login"]'); while (row && row !== form && row.children.length < 2) row = row.parentElement;
    if (row && row !== form && !row.contains(pass)) row.classList.add("kb-row");
    const keep = '[role="dialog"],[role="alert"],[role="alertdialog"],script,style,link';
    for (let e = form; e.parentElement && e !== document.body; e = e.parentElement) {
      for (const x of e.parentElement.children) if (x !== e && !x.matches(keep) && !x.querySelector('[role="dialog"],[role="alert"],[role="alertdialog"]')) x.classList.add("kb-off");
      if (e.parentElement !== document.body) e.parentElement.classList.add("kb-up");
    }
    return true;
  };
  const go = () => { if (tidy()) return; const o = new MutationObserver(() => { if (tidy()) o.disconnect(); }); o.observe(document.documentElement, { childList: true, subtree: true }); setTimeout(() => o.disconnect(), 15000); };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", go); else go();
})();
