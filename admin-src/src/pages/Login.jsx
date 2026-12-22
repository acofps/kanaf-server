import React, { useState } from "react";
import { LogIn, Mail, KeyRound, ShieldCheck } from "lucide-react";
import { api } from "../api.js";
import { C } from "../theme.js";
import { Button, Field, Input, ErrorBar } from "../ui.jsx";

/* ============================================================
   الدخول.

   لا يُخزَّن أي رمز في المتصفح — الجلسة كوكي httpOnly يضبطه
   الخادم. ولهذا اللوحة تُخدَم من أصل الخادم نفسه: كوكي
   SameSite=Strict لا يُرسل عبر المواقع مهما ضُبط CORS.
   ============================================================ */

export default function Login({ onDone }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  const submit = async (e) => {
    e.preventDefault();
    setBusy(true); setErr("");
    try { const r = await api.login(email.trim(), password); onDone(r.admin); }
    catch (ex) { setErr(ex?.arabic || "تعذّر الدخول."); }
    finally { setBusy(false); }
  };

  return (
    <div className="login min-h-screen flex items-center justify-center p-5">
      <form onSubmit={submit} className="w-full panel p-7" style={{ maxWidth: 420, borderRadius: 24 }}>
        <div className="text-center mb-6">
          <img src="/favicon.svg" alt="" width="64" height="64" className="mx-auto mb-3" />
          <h1 className="text-xl font-bold" style={{ color: C.text }}>لوحة تنفس بحرية</h1>
          <p className="text-[13px] mt-1" style={{ color: C.textMuted }}>أهلاً بك. سجّل دخولك للمتابعة.</p>
        </div>

        <div className="grid gap-3">
          <Field label={<span className="inline-flex items-center gap-1.5"><Mail size={14} /> البريد</span>}>
            <Input type="email" dir="ltr" value={email} autoComplete="username"
              onChange={(e) => setEmail(e.target.value)} />
          </Field>
          <Field label={<span className="inline-flex items-center gap-1.5"><KeyRound size={14} /> كلمة المرور</span>}>
            <Input type="password" dir="ltr" value={password} autoComplete="current-password"
              onChange={(e) => setPassword(e.target.value)} />
          </Field>
          <ErrorBar error={err} />
          <Button type="submit" busy={busy}><LogIn size={16} /> دخول</Button>
        </div>
        <p className="flex items-center justify-center gap-1.5 text-[12px] mt-5" style={{ color: C.textFaint }}><ShieldCheck size={14} /> كل إجراء حساس يُسجَّل باسمك ووقته.</p>
      </form>
    </div>
  );
}
