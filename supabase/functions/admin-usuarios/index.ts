// Acessos do sistema de compras (Supabase Auth), só para quem tem o papel GABRIEL.
// O cadastro aberto (signup) fica desligado: os usuários nascem aqui, com e-mail da empresa e uma
// senha temporária que a pessoa troca no primeiro acesso. A chave de serviço só existe aqui.
//
// POST { acao: "listar" }
// POST { acao: "criar", email, nome, papel, usuario?, whatsapp? }   -> { senhaTemporaria }
// POST { acao: "nova_senha", user_id }                                -> { senhaTemporaria }
// POST { acao: "atualizar", user_id, nome?, papel?, ativo?, whatsapp? }
import { createClient } from "jsr:@supabase/supabase-js@2";

const DOMINIOS = (Deno.env.get("DOMINIOS_PERMITIDOS") ?? "yesmocelin.com.br").split(",").map((d) => d.trim().toLowerCase()).filter(Boolean);
const PAPEIS = ["GABRIEL", "ADMIN", "GERENCIA", "SELLER"];
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const resposta = (corpo: unknown, status = 200) =>
  new Response(JSON.stringify(corpo), { status, headers: { ...cors, "Content-Type": "application/json" } });

/** Senha temporária: 14 caracteres sem os que confundem (0/O, 1/l/I). */
function senhaTemporaria() {
  const letras = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(14));
  return Array.from(bytes, (b) => letras[b % letras.length]).join("");
}
const texto = (v: unknown, max = 120) => (typeof v === "string" ? v.trim().slice(0, max) : "");

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return resposta({ erro: "Use POST" }, 405);

  const url = Deno.env.get("SUPABASE_URL")!;
  const admin = createClient(url, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });

  // Quem pede: precisa estar logado e ter o papel GABRIEL, ativo.
  const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  const { data: quem } = await admin.auth.getUser(token);
  if (!quem?.user) return resposta({ erro: "Entre com seu usuário para administrar acessos." }, 401);
  const { data: perfil } = await admin.from("perfis").select("papel, ativo").eq("user_id", quem.user.id).maybeSingle();
  if (!perfil?.ativo || perfil.papel !== "GABRIEL") return resposta({ erro: "Só o Gabriel administra os acessos." }, 403);

  const corpo = await req.json().catch(() => ({}));
  const acao = texto(corpo.acao, 20);

  if (acao === "listar") {
    const { data, error } = await admin.from("perfis").select("user_id, email, usuario, nome, papel, ativo, trocar_senha, whatsapp, criado_em").order("nome");
    if (error) return resposta({ erro: error.message }, 500);
    return resposta({ perfis: data });
  }

  if (acao === "criar") {
    const email = texto(corpo.email, 160).toLowerCase();
    const nome = texto(corpo.nome);
    const papel = PAPEIS.includes(corpo.papel) ? corpo.papel : "SELLER";
    const usuario = texto(corpo.usuario, 60).toLowerCase() || null;
    const whatsapp = texto(corpo.whatsapp, 20).replace(/\D/g, "") || null;
    if (!nome) return resposta({ erro: "Informe o nome." }, 400);
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return resposta({ erro: "E-mail inválido." }, 400);
    if (!DOMINIOS.includes(email.split("@")[1])) return resposta({ erro: `Use o e-mail da empresa (@${DOMINIOS.join(", @")}).` }, 400);
    const senha = senhaTemporaria();
    const { data: criado, error } = await admin.auth.admin.createUser({ email, password: senha, email_confirm: true, user_metadata: { nome } });
    if (error || !criado?.user) return resposta({ erro: error?.message?.includes("already") ? "Este e-mail já tem acesso." : (error?.message ?? "Não foi possível criar o acesso.") }, 400);
    const { error: e2 } = await admin.from("perfis").insert({ user_id: criado.user.id, email, nome, papel, usuario, whatsapp, trocar_senha: true });
    if (e2) {
      await admin.auth.admin.deleteUser(criado.user.id);
      return resposta({ erro: e2.message.includes("usuario") ? "Este usuário antigo já está ligado a outro acesso." : e2.message }, 400);
    }
    return resposta({ ok: true, senhaTemporaria: senha });
  }

  const userId = texto(corpo.user_id, 60);
  if (!userId) return resposta({ erro: "Informe o acesso." }, 400);

  if (acao === "nova_senha") {
    const senha = senhaTemporaria();
    const { error } = await admin.auth.admin.updateUserById(userId, { password: senha });
    if (error) return resposta({ erro: error.message }, 400);
    await admin.from("perfis").update({ trocar_senha: true }).eq("user_id", userId);
    return resposta({ ok: true, senhaTemporaria: senha });
  }

  if (acao === "atualizar") {
    const mudar: Record<string, unknown> = {};
    if (typeof corpo.nome === "string" && corpo.nome.trim()) mudar.nome = texto(corpo.nome);
    if (PAPEIS.includes(corpo.papel)) mudar.papel = corpo.papel;
    if (typeof corpo.ativo === "boolean") mudar.ativo = corpo.ativo;
    if (typeof corpo.whatsapp === "string") mudar.whatsapp = corpo.whatsapp.replace(/\D/g, "") || null;
    // Ninguém tira o próprio acesso de administrador por engano.
    if (userId === quem.user.id && (mudar.ativo === false || (mudar.papel && mudar.papel !== "GABRIEL"))) {
      return resposta({ erro: "Você não pode desativar nem rebaixar o seu próprio acesso." }, 400);
    }
    const { error } = await admin.from("perfis").update(mudar).eq("user_id", userId);
    if (error) return resposta({ erro: error.message }, 400);
    // Desativado: também não consegue renovar a sessão no Auth.
    if (typeof mudar.ativo === "boolean") await admin.auth.admin.updateUserById(userId, { ban_duration: mudar.ativo ? "none" : "876000h" });
    return resposta({ ok: true });
  }

  return resposta({ erro: "Ação desconhecida." }, 400);
});
