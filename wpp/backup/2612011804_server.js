// ============================================================
// ⚠️ BACKUP: 2612011804_server.js
// Data do backup: 01/12/2026 18:04
// Arquivo original: wpp/server.js — V.2612011738
// ============================================================
//
// MOTIVO DO BACKUP:
// O bot tratava CHAMADAS de voz/vídeo como se fossem mensagens privadas,
// disparando indevidamente o fluxo de resposta de cobrança.
//
// PROBLEMA RESOLVIDO:
// - Uma chamada chega em messages.upsert com msg.message.call preenchido.
// - Como o JID não termina em "@g.us", caía no ramo de mensagem privada e
//   era entregue a processarRespostaCobranca().
// - Sequência real capturada no log de 01/12/2026 (~17:55):
//     ↳ de=254605862633726@lid fromMe=false texto="<call>"
//     💬 Mensagem privada recebida de: 254605862633726@lid
//     ℹ️  Cliente NÃO encontrado (nem por JID Alt, nem por JID primário)
//     ⚠️  Erro ao enviar via API: fetch failed
//     transaction failed, rolling back
//     ❌ Erro ao processar resposta cobrança: forbidden
// - Efeitos: transação revertida no banco, "resposta genérica" enviada a
//   quem apenas ligou, e erro "forbidden" do WhatsApp no encaminhamento.
//
// FUNÇÕES ALTERADAS:
// - listener 'messages.upsert': passa a ignorar msg.message.call e
//   msg.message.callLogMesssage ANTES de qualquer processamento, e também
//   mensagens sem msg.message (notificações de sistema sem conteúdo).
// - [novo] listener 'call': apenas registra a chamada no log, sem agir.
//   Serve para saber quem liga para o número do bot.
//
// SOLUÇÃO:
// - Chamada nunca mais entra no fluxo de cobrança.
// - Nenhuma resposta automática é enviada a quem só ligou.
// - Mantida a instrumentação de diagnóstico (logger 'warn' + log de UPSERT)
//   introduzida em V.2612011738; reverter quando o número novo estabilizar.
//
// ============================================================
// ============================================================
// wpp/server.js — V.2612011738
// Allmax Gestão de Cotas — Marujo⚓
// Inicialização, conexão WhatsApp e rotas HTTP
// + Localização em tempo real: tracking + ranking
// CORREÇÃO (14/09 01:20): Comentar TODAS as chamadas de funções geo
// + Sistema 70m: DESABILITADO (14/09 00:53) - Até segunda ordem
// REBUILD: Forçando deploy limpo (Railway cache fix)
// DEBUG: Rota /versao-html para verificar arquivo servido (07/10/2026 21:47)
// FIX (24/10 16:20): Passa mensagem completa para orcamentos.js (bug upload anexos)
// NEW (30/10 12:15): Integração web-app/routes/orcamentos.js (sistema web estilo chat)
// NEW (30/10 23:07): Encaminhamento automático de respostas sobre cobranças
// FIX (01/12 06:47): Backoff progressivo na reconexão (405 — hipótese de bloqueio de IP
//                    depois DESCARTADA por teste; causa real na linha abaixo)
// FIX (01/12 07:35): /reset-sessao apagava caminho inexistente; agora usa AUTH_DIR
// FIX (01/12 07:55): CAUSA RAIZ do 405 — versão WA Web expirada (ver backup)
// DIAG (01/12 17:38): Bot "conectado porém surdo" — parou de receber mensagens
//                     às ~16:00 sem gerar log; restart não resolveu. Socket vivo
//                     (/grupos devolve 604 grupos). Logger do Baileys sobe para
//                     'warn' e messages.upsert passa a logar ANTES do filtro de
//                     'notify'. Mudança só de observabilidade — REVERTER depois.
// ============================================================

// Carrega .env apenas em desenvolvimento (Railway usa variáveis de ambiente diretas)
if (process.env.NODE_ENV !== 'production' && !process.env.RAILWAY_ENVIRONMENT) {
  try {
    await import('dotenv/config')
  } catch (err) {
    console.warn('⚠️ dotenv não encontrado (ok em produção com variáveis de ambiente)')
  }
}

import express from 'express'
import path from 'path'
import { fileURLToPath } from 'url'
import fs from 'fs'
import QRCode from 'qrcode'
import P from 'pino'
import pkg from 'pg'
import { rm } from 'fs/promises'

import {
  handleAlterarGrupo,
  tratarConfirmacaoGrupoCerto
} from './renomear-grupos.js'
import { handleColaboradoresGrupo, handleColaboradoresTodos, handleAdicionarTitular } from './grupos-admin.js'
import { handleCriarOuAtualizarGrupo } from './criar-ou-atualizar-grupo.js'

import retornoRoutes from './msg_externa.js'
import bancoRouter, { inicializarSistemaBancario } from './routes/banco/index.js'
import fileTokensRouter from './routes/banco/file-tokens-api.js'
import visualizadorTokenRouter from './routes/visualizador-token.js'
import wppApiRouter from './wpp-api.js'
import {
  ehComandoListarPendentes,
  estaProcessandoPendentes,
  listarPendentes,
  processarRespostaPendentes,
  processarImagemPendente
} from './routes/banco/comando-pendentes.js'
import { isGrupoFinanceiro, identificarEmpresaPorGrupo } from './config/grupos-financeiros.js'

import makeWASocket, {
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason,
  Browsers
} from '@whiskeysockets/baileys'

import { processarFila } from './fila.js'
import { obterPrevisaoNavegacao, parsearComandoPrevisao, enviarPrevisaoDiaria } from './previsao.js'
import { sincronizarGruposAgenda } from './grupos.js'
import { ehComandoCalendario, handleCalendario } from './comandos/calendario.js'
import { ehComandoRetorno, estaAguardandoRetorno, handleRetorno, handleConfirmacaoRetorno } from './comandos/retorno.js'
import { tratarComandoHoraMotor } from './comandos/hora_motor.js'
import { tratarComandoSaida, buscarColaborador } from './comandos/saida.js'
import { tratarComandoAdmin, ehGrupoAdm } from './comandos/admin.js'
import { enviarAlertasHMRetornoPendente } from './alerta_hm_retorno.js'
import { mostrarMenuOrcamentos, processarMensagemOrcamentos } from './comandos/orcamentos.js'
import orcamentosWebRouter from '../web-app/routes/orcamentos.js'
import { processarRespostaCobranca } from './comandos/encaminhamento-cobranca.js'
import { executarImportacaoFeriados } from './importar-feriados-cron.js'
// GEOLOCALIZAÇÃO DESABILITADA (14/09/2026) - Até segunda ordem
// import { handleLocalizacao, verificarPosicoesExpiradas, verificarPosicoes70Metros, enviarPerguntaConfirmacao70m, buscarRankingAtual, atualizarRankingEmTodosGrupos } from './localizacao.js'


const { Pool } = pkg
const VERSAO_WPP = 'Allmax®260911195500'
console.log('VERSAO SERVER:', VERSAO_WPP)

const app = express()
const PORT = process.env.PORT || 8080

// ============================================================
// CORS: Permitir requisições do Vercel
// V.2606041450
// ============================================================
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*')
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS')
  res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization')

  if (req.method === 'OPTIONS') {
    return res.sendStatus(200)
  }

  next()
})

// ============================================================
// SISTEMA 70m: Estado em memória para confirmações pendentes
// DESABILITADO (14/09/2026) - Até segunda ordem
// ============================================================
// const aguardandoConfirmacao70m = new Map()
// Chave: grupoId
// Valor: { agendamentoId, pb, cota, ultimaPergunta, tentativas }

// Resolver caminho absoluto para ESM
const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

// Servir arquivos estáticos da pasta public (mapa de rastreamento)
// public/ está na raiz do projeto (um nível acima de wpp/)
const publicPath = path.join(__dirname, '..', 'public')
const webAppPath = path.join(__dirname, '..', 'web-app')
console.log('📁 Working directory:', process.cwd())
console.log('📁 __dirname:', __dirname)
console.log('📁 Servindo arquivos estáticos de:', publicPath)
console.log('📁 Servindo web-app de:', webAppPath)

// ============================================================
// 🚫 MIDDLEWARE ANTI-CACHE (Railway Edge/CDN fix)
// ============================================================
// Railway estava cacheando arquivos .html através do Railway Edge,
// causando versões antigas sendo servidas mesmo após deploy.
// Este middleware força NO-CACHE para todos os arquivos HTML.
// ============================================================
app.use((req, res, next) => {
  // Aplicar apenas para arquivos .html
  if (req.path.endsWith('.html')) {
    res.set({
      'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
      'Pragma': 'no-cache',
      'Expires': '0',
      'Surrogate-Control': 'no-store'
    })
  }
  next()
})

app.use(express.static(publicPath))

// Servir arquivos públicos do web-app (CSS, JS)
app.use('/css', express.static(path.join(webAppPath, 'public', 'css')))
app.use('/js', express.static(path.join(webAppPath, 'public', 'js')))

app.use(express.json())

// CORS para permitir requisições do Vercel
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*')
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS')
  res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  if (req.method === 'OPTIONS') {
    return res.sendStatus(200)
  }
  next()
})

app.use('/msg_externa', retornoRoutes)
app.use('/api/banco', bancoRouter)
app.use('/api/banco/tokens', fileTokensRouter)
app.use('/visualizador', visualizadorTokenRouter)
app.use('/api/wpp', wppApiRouter)
app.use('/api/orcamentos', orcamentosWebRouter)

// Rota de teste
app.get('/teste-orcamentos', (req, res) => {
  res.send('✅ Sistema de orçamentos carregado! webAppPath: ' + webAppPath)
})

// Rota para servir página de orçamentos web
app.get('/orcamentos', (req, res) => {
  res.sendFile(path.join(webAppPath, 'views', 'orcamentos.html'))
})

const pool = new Pool({
  connectionString: process.env.POSTGRES_URL || process.env.DATABASE_URL
})

let sock = null
let qrAtual = null
let conectado = false

// Disponibilizar sock e conectado para as rotas da API
app.use((req, res, next) => {
  req.app.locals.sock = sock
  req.app.locals.conectado = conectado
  next()
})
let iniciando = false

let ultimoEvento = null
let ultimaConexaoEm = null
let ultimaDesconexaoEm = null
let motivoDesconexao = null
let ultimoQrEm = null
let ultimaFalhaEnvioEm = null
let erroUltimoEnvio = null
let ultimaMensagemEnviadaEm = null
let processandoFila = false
const iniciadoEm = new Date()

// Caminho da sessão no volume do Railway. Fixo de propósito: o bot roda
// só em produção. Antes estava repetido em 3 pontos, e o /reset-sessao
// apagava './auth_info_baileys', que não existe lá — o reset não limpava nada.
const AUTH_DIR = '/data/auth_info'

// O WhatsApp recusa o handshake (405) quando a versão anunciada expira.
// fetchLatestBaileysVersion() NÃO pergunta ao WhatsApp: lê uma constante do
// repositório do Baileys e ainda assim retorna isLatest: true. Quando essa
// constante fica atrás da revisão viva, todo handshake vira 405.
// Ver WhiskeySockets/Baileys#2943 e openclaw/openclaw#209690 (01/12/2026).
// Por isso a fonte primária é a lista do wppconnect, que acompanha a viva.
const URL_VERSOES_WA = 'https://raw.githubusercontent.com/wppconnect-team/wa-version/main/versions.json'

async function obterVersaoWhatsApp() {
  if (process.env.WA_VERSION) {
    const fixa = process.env.WA_VERSION.split('.').map(Number)
    console.log(`📱 Versão WhatsApp Web (fixada): ${fixa.join('.')}`)
    return fixa
  }

  try {
    const resp = await fetch(URL_VERSOES_WA, { signal: AbortSignal.timeout(15000) })
    const { currentVersion } = await resp.json()
    const versao = currentVersion.replace(/-.*$/, '').split('.').map(Number)
    if (versao.length !== 3 || versao.some(Number.isNaN)) throw new Error(`formato inesperado: ${currentVersion}`)
    console.log(`📱 Versão WhatsApp Web: ${versao.join('.')}`)
    return versao
  } catch (err) {
    const { version } = await fetchLatestBaileysVersion()
    console.warn(`⚠️ Lista de versões indisponível (${err.message}); usando fallback do Baileys: ${version.join('.')}`)
    return version
  }
}

async function limparSessao() {
  await rm(AUTH_DIR, { recursive: true, force: true })
  console.log(`🧹 Sessão apagada (${AUTH_DIR}).`)
}

// ============================================================
// RECONEXÃO COM BACKOFF PROGRESSIVO
// ============================================================
const ESPERAS_RECONEXAO = [8_000, 15_000, 30_000, 60_000, 180_000, 300_000, 600_000, 900_000]

// statusCode 405 = WhatsApp recusou o handshake, normalmente bloqueio de IP por
// rate limit. Tentar de novo em segundos renova o bloqueio em vez de esperá-lo
// expirar, então essas falhas entram direto na faixa de minutos.
const INDICE_INICIAL_405 = 4

let falhasConsecutivas = 0
let reconexaoAgendada = false

function agendarReconexao(statusCode) {
  if (reconexaoAgendada) return
  reconexaoAgendada = true

  const base = statusCode === 405 ? INDICE_INICIAL_405 : 0
  const indice = Math.min(base + falhasConsecutivas, ESPERAS_RECONEXAO.length - 1)
  const espera = ESPERAS_RECONEXAO[indice]
  falhasConsecutivas++

  console.log(`⏳ Reconectando em ${Math.round(espera / 1000)}s (falha ${falhasConsecutivas}, status ${statusCode ?? 'n/d'})`)

  setTimeout(() => {
    reconexaoAgendada = false
    iniciarBot()
  }, espera)
}

// ============================================================
// SISTEMA 70m: Handler de confirmação S/N
// DESABILITADO (14/09/2026) - Até segunda ordem
// ============================================================
/*
async function handleConfirmacao70m(sock, pool, grupoId, texto, remetente) {
  const estado = aguardandoConfirmacao70m.get(grupoId)
  if (!estado) return false

  // Validar se é colaborador
  const colaborador = await buscarColaborador(pool, remetente)
  if (!colaborador) {
    console.log(`⚠️ Resposta S/N ignorada: ${remetente} não é colaborador`)
    return true // Consumiu mensagem mas ignorou
  }

  const textoNorm = texto.trim().toLowerCase()

  // ============================================================
  // Resposta: S (SIM - Confirmar retorno)
  // ============================================================
  if (/^s$/i.test(textoNorm)) {
    try {
      // Registrar retorno
      await pool.query(
        `UPDATE public."P_BOAT_z_10_Saida_Emb"
         SET "Dt_Retorno" = NOW() AT TIME ZONE 'America/Sao_Paulo'
         WHERE "ID" = $1`,
        [estado.agendamentoId]
      )

      const agora = new Date()
      const dataRetorno = agora.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' })
      const horaRetorno = agora.toLocaleTimeString('pt-BR', {
        timeZone: 'America/Sao_Paulo',
        hour: '2-digit',
        minute: '2-digit'
      })

      const timestamp = agora.toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)

      const mensagem = `✅ *RETORNO CONFIRMADO*

RETORNO_${timestamp}
${dataRetorno} ${horaRetorno}
${colaborador.nome}
Emb ${estado.pb}-${estado.cota}

Sistema 70m

${VERSAO_WPP}`

      await sock.sendMessage(grupoId, { text: mensagem })
      aguardandoConfirmacao70m.delete(grupoId)

      console.log(`✅ Retorno 70m confirmado: ${estado.pb}-${estado.cota}`)
      return true

    } catch (erro) {
      console.error('❌ Erro ao registrar retorno 70m:', erro)
      await sock.sendMessage(grupoId, {
        text: `❌ Erro ao registrar retorno. Tente novamente ou use RRR.\n\n${VERSAO_WPP}`
      })
      aguardandoConfirmacao70m.delete(grupoId)
      return true
    }
  }

  // ============================================================
  // Resposta: N (NÃO - Aguardar 5 minutos)
  // ============================================================
  if (/^n$/i.test(textoNorm)) {
    await sock.sendMessage(grupoId, {
      text: `❌ Retorno não confirmado\n\nNova confirmação em 5 minutos.\n\n${VERSAO_WPP}`
    })
    aguardandoConfirmacao70m.delete(grupoId)
    console.log(`❌ Retorno 70m negado: ${estado.pb}-${estado.cota}`)
    return true
  }

  // Não é S nem N: ignora
  return false
}
*/

async function iniciarBot() {
  if (iniciando) return
  iniciando = true

  console.log('🚀 Iniciando bot WhatsApp...')

  try {
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR)
    const version = await obterVersaoWhatsApp()

    sock = makeWASocket({
      version,
      auth: state,
      browser: Browsers.macOS('Desktop'),
      // DIAG 01/12 17:38: 'silent' engolia falhas internas do Baileys
      // (decifragem, sessão, Bad MAC). Em 'warn' elas aparecem no log.
      // REVERTER para 'silent' quando o diagnóstico terminar.
      logger: P({ level: 'warn' }),
      syncFullHistory: false,
      markOnlineOnConnect: false
    })

    sock.ev.on('creds.update', saveCreds)

    sock.ev.on('connection.update', async (update) => {
      const { connection, qr, lastDisconnect } = update
      const statusCode = lastDisconnect?.error?.output?.statusCode

      console.log('🔥 UPDATE:', {
        connection,
        qr: qr ? 'QR_GERADO' : undefined,
        statusCode,
        error: lastDisconnect?.error?.message
      })

      if (qr) {
        qrAtual = qr
        conectado = false
        ultimoQrEm = new Date().toISOString()
        ultimoEvento = 'QR_GERADO'
      }

      if (connection === 'open') {
        console.log('✅ WhatsApp conectado!')
        conectado = true
        qrAtual = null
        ultimoEvento = 'CONECTADO'
        ultimaConexaoEm = new Date().toISOString()
        motivoDesconexao = null
        falhasConsecutivas = 0

        // Configurar WhatsApp para notificações bancárias
        const { setSockWhatsApp: configurarWebhookAsaas } = await import('./routes/banco/asaas-webhook.js')
        configurarWebhookAsaas(sock)
      }

      if (connection === 'close') {
        conectado = false
        iniciando = false
        ultimoEvento = 'DESCONECTADO'
        ultimaDesconexaoEm = new Date().toISOString()
        motivoDesconexao = lastDisconnect?.error?.message || null

        if (statusCode === DisconnectReason.loggedOut || statusCode === 401) {
          await limparSessao()
          qrAtual = null
          falhasConsecutivas = 0
          if (!reconexaoAgendada) {
            reconexaoAgendada = true
            setTimeout(() => {
              reconexaoAgendada = false
              iniciarBot()
            }, 3000)
          }
          return
        }

        agendarReconexao(statusCode)
      }
    })

    // ============================================================
    // LISTENER DE MENSAGENS
    // ============================================================
    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      // ============================================================
      // DIAG (01/12 17:38) — REMOVER APÓS O DIAGNÓSTICO
      // Loga ANTES do filtro para revelar se as mensagens chegam e estão
      // sendo descartadas por não virem como 'notify'.
      // ============================================================
      console.log(`📨 UPSERT type=${type} qtd=${messages?.length ?? 0}`)
      for (const m of (messages || [])) {
        const previa =
          m.message?.conversation ||
          m.message?.extendedTextMessage?.text ||
          `<${Object.keys(m.message || {}).join(',') || 'vazio'}>`
        console.log(
          `   ↳ de=${m.key?.remoteJid} participante=${m.key?.participant ?? '-'} ` +
          `fromMe=${m.key?.fromMe} texto="${String(previa).slice(0, 40)}"`
        )
      }

      if (type !== 'notify') {
        console.log(`⚠️ DESCARTADO: type="${type}" não é 'notify'`)
        return
      }

      for (const msg of messages) {
        try {
          if (msg.key.fromMe) continue

          // ============================================================
          // MENSAGENS PRIVADAS → Respostas sobre cobranças
          // ============================================================
          const ehMensagemPrivada = !msg.key.remoteJid?.endsWith('@g.us')

          if (ehMensagemPrivada) {
            // Tentar processar como resposta de cobrança
            const processado = await processarRespostaCobranca(sock, pool, msg)

            if (processado) {
              // Resposta de cobrança tratada
              continue
            }

            // Se não for resposta de cobrança, ignorar (mensagens privadas não têm outros comandos)
            continue
          }

          // ============================================================
          // MENSAGENS DE GRUPO (daqui para baixo)
          // ============================================================
          const grupoId = msg.key.remoteJid
          // Remetente: em grupos vem em msg.key.participant
          const remetente = msg.key.participant || msg.key.remoteJid

          // ============================================================
          // LOCALIZAÇÃO EM TEMPO REAL → Retorno automático + Ranking
          // DESABILITADO (14/09/2026) - Até segunda ordem
          // ============================================================
          // if (await handleLocalizacao(sock, pool, grupoId, msg)) continue

          const texto = (
            msg.message?.conversation ||
            msg.message?.extendedTextMessage?.text ||
            ''
          ).trim()

          // ============================================================
          // Grupos Financeiros — Comandos bancários
          // IMPORTANTE: Processar ANTES da verificação de texto
          // para permitir envio de imagens sem legenda!
          // ============================================================
          if (isGrupoFinanceiro(grupoId)) {
            console.log('💼 [FINANCEIRO] Grupo financeiro detectado:', grupoId)
            const empresa = identificarEmpresaPorGrupo(grupoId)
            console.log('   Empresa:', empresa)

            // Comando "lll" - Listar pendentes
            if (ehComandoListarPendentes(texto)) {
              console.log('📝 [FINANCEIRO] Comando "lll" detectado')
              await listarPendentes(sock, grupoId, empresa)
              continue
            }

            // Processando resposta de pendentes
            const estaProcessando = estaProcessandoPendentes(grupoId)
            console.log('🔄 [FINANCEIRO] Está processando pendentes?', estaProcessando)

            if (estaProcessando) {
              // Debug: mostrar estrutura completa da mensagem
              console.log('📦 [FINANCEIRO] Estrutura msg.message:', JSON.stringify(Object.keys(msg.message || {})))

              const temImagem = !!msg.message?.imageMessage
              const temDocumento = !!msg.message?.documentMessage
              console.log('📎 [FINANCEIRO] Tem imagem?', temImagem)
              console.log('📄 [FINANCEIRO] Tem documento?', temDocumento)

              // Verificar se é imagem ou documento (PDF)
              if (temImagem || temDocumento) {
                console.log('🖼️ [FINANCEIRO] Chamando processarImagemPendente...')
                await processarImagemPendente(sock, grupoId, msg)
              } else {
                console.log('💬 [FINANCEIRO] Chamando processarRespostaPendentes...')
                console.log('   Texto recebido:', texto?.substring(0, 50))
                await processarRespostaPendentes(sock, grupoId, msg, remetente)
              }
              continue
            }
          }

          // ============================================================
          // Grupo ORÇAMENTOS — sistema de orçamentos
          // ID: 120363412373130577@g.us
          // IMPORTANTE: Processar ANTES da verificação de texto
          // para permitir envio de imagens/anexos sem legenda!
          // ============================================================
          const GRUPO_ORCAMENTOS = '120363412373130577@g.us'
          if (grupoId === GRUPO_ORCAMENTOS) {
            console.log('📊 [ORCAMENTOS] Grupo orçamentos detectado:', grupoId)

            // Comando "menu" ou "mmm" abre o menu principal
            if (texto && /^(menu|mmm)$/i.test(texto.trim())) {
              await mostrarMenuOrcamentos(sock, remetente, grupoId)
              continue
            }

            // Processar demais mensagens do fluxo de orçamentos
            // Passa msg (mensagem completa) para suportar anexos/mídia
            console.log('📦 [ORCAMENTOS] Estrutura msg.message:', JSON.stringify(Object.keys(msg.message || {})))
            await processarMensagemOrcamentos(sock, remetente, grupoId, texto, msg)
            continue
          }

          // ============================================================
          // Verificar se tem texto (após processar imagens financeiras e orçamentos)
          // ============================================================
          if (!texto) continue

          // ============================================================
          // Grupo Administrativo — roteamento exclusivo
          // ============================================================
          if (ehGrupoAdm(grupoId)) {
            await tratarComandoAdmin(sock, pool, grupoId, remetente, texto)
            continue
          }

          const horaMotorTratado = await tratarComandoHoraMotor(
  sock, pool, grupoId, remetente, texto, buscarColaborador
)
if (horaMotorTratado) continue

          // ============================================================
          // Comando Saída — SSS / colaborador
          // ============================================================
          const saidaTratada = await tratarComandoSaida(sock, pool, grupoId, remetente, texto)
          if (saidaTratada) {
            continue
          }

          // ============================================================
          // Sistema 70m: Confirmação S/N de retorno semi-automático
          // DESABILITADO (14/09/2026) - Até segunda ordem
          // ============================================================
          /*
          if (aguardandoConfirmacao70m.has(grupoId)) {
            const respondeu = await handleConfirmacao70m(sock, pool, grupoId, texto, remetente)
            if (respondeu) continue
          }
          */

          // Aguardando confirmação de retorno
          if (estaAguardandoRetorno(grupoId)) {
            await handleConfirmacaoRetorno(sock, pool, grupoId, texto)
            continue
          }

          // Comando Previsão do tempo — ppp / ppp 02
          const cmdPrevisao = parsearComandoPrevisao(texto)
          if (cmdPrevisao.valido) {
            if (cmdPrevisao.erro) {
              await sock.sendMessage(grupoId, { text: cmdPrevisao.erro })
            } else {
              const previsao = await obterPrevisaoNavegacao(cmdPrevisao.diasAFrente)
              await sock.sendMessage(grupoId, { text: previsao })
            }
            continue
          }

          // Comando Calendário
          if (ehComandoCalendario(texto)) {
            await handleCalendario(sock, pool, grupoId)
            continue
          }

          // Comando Retorno
          if (ehComandoRetorno(texto)) {
            await handleRetorno(sock, pool, grupoId, remetente)
            continue
          }

          // Comando ??? (Ajuda/Instruções)
          if (/^\?{3,}$/.test(texto.trim())) {
            const mensagemAjuda = `📱*CALENDÁRIO ONLINE*

✅ Consultar datas
✅ Agendar suas saídas
✅ Cancelar agendamentos
✅ Acompanhar as reservas

⚓*MARUJO*
🤖ASSISTENTE VIRTUAL

Seu marinheiro digital está sempre de prontidão! 🛟

Basta enviar uma das opções abaixo neste grupo:

📅 *ccc* → Receber o link de acesso ao *Calendário* Online

🔄 *rrr* → Solicitar automaticamente o *R*etorno da Embarcação

🌤️ *ppp* → Receber a *P*revisão do Tempo para o dia atual

📆 *ppp DD* → Receber a *P*revisão do Tempo para uma data (DD) futura, até 15 dias


O *MARUJO* 🤖 responderá automaticamente com as informações solicitadas

💡quando quiser rever essas instruções, digite 3x interrogação, assim *???*`

            await sock.sendMessage(grupoId, { text: mensagemAjuda })
            continue
          }

         } catch (err) {
          console.error('Erro ao processar mensagem:', err.message)
          try {
            await sock.sendMessage(grupoId, { text: `🔴 ERRO: ${err.message}` })
          } catch {}
        }
      }
    })

  } catch (err) {
    console.error('💥 Erro ao iniciar bot:', err)
    iniciando = false
    setTimeout(iniciarBot, 8000)
  }
}

// ============================================================
// ROTAS HTTP
// ============================================================

app.get('/', (req, res) => {
  res.send(`
    <h1>WPP Bot rodando 🚀</h1>
    <p>Status: ${conectado ? 'Conectado ✅' : 'Aguardando conexão ⏳'}</p>
    <p>Versão: ${VERSAO_WPP}</p>
    <p><a href="/status">Status</a></p>
    <p><a href="/qr">QR Code</a></p>
    <p><a href="/grupos">Listar grupos</a></p>
    <p><a href="/sincronizar-grupos-agenda">Sincronizar grupos agenda</a></p>
  `)
})

app.get('/status', async (req, res) => {
  let pendentes = null
  let numero = null
  let nome = null

  try {
    const rs = await pool.query(
      `SELECT COUNT(*)::int AS total FROM public.wpp_fila_agenda WHERE status = 'pendente'`
    )
    pendentes = rs.rows[0].total
  } catch (err) {
    console.error('Erro ao consultar fila pendente:', err.message)
  }

  try {
    numero = sock?.user?.id?.split(':')[0] || null
    nome = sock?.user?.name || sock?.user?.verifiedName || ''
  } catch (err) {
    numero = null
    nome = ''
  }

  const mem = process.memoryUsage()
  let statusConexao = 'desconectado'
  if (conectado) statusConexao = 'conectado'
  else if (qrAtual) statusConexao = 'aguardando_qr'
  else if (iniciando) statusConexao = 'iniciando'

  res.json({
    online: true,
    whatsappConectado: conectado,
    statusConexao,
    qrDisponivel: !!qrAtual,
    filaPendentes: pendentes,
    filaProcessando: processandoFila,
    numeroConectado: numero,
    nomePerfil: nome,
    ultimoEvento,
    ultimaConexaoEm,
    ultimaDesconexaoEm,
    motivoDesconexao,
    ultimoQrEm,
    ultimaMensagemEnviadaEm,
    ultimaFalhaEnvioEm,
    erroUltimoEnvio,
    versao: VERSAO_WPP,
    horaServidor: new Date().toISOString(),
    uptimeSegundos: Math.floor(process.uptime()),
    iniciadoEm: iniciadoEm.toISOString(),
    nodeEnv: process.env.NODE_ENV || null,
    ambiente: process.env.RAILWAY_ENVIRONMENT_NAME || process.env.NODE_ENV || 'production',
    railwayInstance: process.env.RAILWAY_REPLICA_ID || process.env.HOSTNAME || null,
    pid: process.pid,
    memoriaUsoMB: {
      rss: Math.round(mem.rss / 1024 / 1024),
      heapTotal: Math.round(mem.heapTotal / 1024 / 1024),
      heapUsed: Math.round(mem.heapUsed / 1024 / 1024)
    }
  })
})

app.get('/reset-sessao', async (req, res) => {
  try {
    conectado = false
    qrAtual = null
    ultimoEvento = 'RESET_SESSAO_FORCADO'
    motivoDesconexao = 'Reset manual de sessão para troca de celular'
    try { if (sock) await sock.logout() } catch (e) { console.log('Logout ignorado:', e.message) }
    sock = null
    await rm(AUTH_DIR, { recursive: true, force: true })
    setTimeout(() => { iniciarBot() }, 2000)
    res.json({ sucesso: true, mensagem: 'Sessão apagada. Aguarde alguns segundos e gere um novo QR.' })
  } catch (err) {
    res.status(500).json({ sucesso: false, erro: err.message })
  }
})

// ============================================================
// ENDPOINT DEBUG: Verificar barcos simulados no banco
// ============================================================
app.get('/debug-simulados', async (req, res) => {
  try {
    const rsAgendamentos = await pool.query(`
      SELECT "ID", "Cod_Emb_PB", "Grupo_Comp_letra",
             "Dt_Agendamento", "Dt_Saída", "Dt_Retorno"
      FROM public."P_BOAT_z_10_Saida_Emb"
      WHERE "Cod_Emb_PB" >= 100 AND "Cod_Emb_PB" < 120
      ORDER BY "Cod_Emb_PB"
    `)

    const rsLocalizacoes = await pool.query(`
      SELECT id, agendamento_id, pb, cota,
             latitude, longitude, distancia_porto_m, criado_em
      FROM public.wpp_localizacao_emb
      WHERE pb >= 100 AND pb < 120
      ORDER BY pb
    `)

    res.json({
      sucesso: true,
      agendamentos: rsAgendamentos.rows,
      localizacoes: rsLocalizacoes.rows,
      totalAgendamentos: rsAgendamentos.rowCount,
      totalLocalizacoes: rsLocalizacoes.rowCount
    })
  } catch (erro) {
    res.status(500).json({ sucesso: false, erro: erro.message })
  }
})

// ============================================================
// ENDPOINT: Mostrar estrutura da tabela
// ============================================================
app.get('/schema-localizacao', async (req, res) => {
  try {
    const rs = await pool.query(`
      SELECT column_name, data_type, is_nullable, column_default
      FROM information_schema.columns
      WHERE table_name = 'wpp_localizacao_emb'
      ORDER BY ordinal_position
    `)
    res.json({ sucesso: true, colunas: rs.rows })
  } catch (erro) {
    res.status(500).json({ sucesso: false, erro: erro.message })
  }
})

// ============================================================
// ENDPOINT: Executar simulação de 20 barcos
// ============================================================
app.get('/simular-fila', async (req, res) => {
  try {
    console.log('🎬 [SIMULAÇÃO] Criando 20 barcos...')

    // Buscar um Cod_Autorizado válido do banco
    const rsAuth = await pool.query(`SELECT "Codigo" FROM public."Cliente" LIMIT 1`)
    const codAutorizado = rsAuth.rows[0]?.Codigo || 1

    console.log('🧹 Limpando barcos simulados antigos...')

    // Limpar simulações anteriores
    const rsDelLoc = await pool.query(`DELETE FROM public.wpp_localizacao_emb WHERE pb >= 100 AND pb < 120`)
    const rsDelAg = await pool.query(`DELETE FROM public."P_BOAT_z_10_Saida_Emb" WHERE "Cod_Emb_PB" >= 100 AND "Cod_Emb_PB" < 120`)

    console.log(`   🗑️  ${rsDelLoc.rowCount} localizações removidas`)
    console.log(`   🗑️  ${rsDelAg.rowCount} agendamentos removidos`)

    const barcosCriados = []

    // Criar 20 barcos com distribuição específica
    for (let i = 0; i < 20; i++) {
      const pb = 100 + i
      const cota = i % 2 === 0 ? `X${i + 1}` : null

      let dist, bearing

      // 2 primeiros barcos: 100m fixo
      if (i < 2) {
        dist = 100
        bearing = i === 0 ? 45 : 135 // Primeiro NE, segundo SE
      }
      // Restantes 18 barcos: 200-1500m distribuídos em 3 setores
      else {
        // Distância uniforme entre 200-1500m
        dist = 200 + Math.floor((1300 / 17) * (i - 2))

        // Distribuir em 3 setores: Nordeste (45°), Leste (90°), Sudeste (135°)
        const setor = (i - 2) % 3
        if (setor === 0) {
          // Nordeste: 30° a 60° (±15° de variação)
          bearing = 45 + (Math.random() * 30 - 15)
        } else if (setor === 1) {
          // Leste: 75° a 105° (±15° de variação)
          bearing = 90 + (Math.random() * 30 - 15)
        } else {
          // Sudeste: 120° a 150° (±15° de variação)
          bearing = 135 + (Math.random() * 30 - 15)
        }
      }

      // Calcular lat/lon
      const bearingRad = bearing * Math.PI / 180
      const lat = -10.21101 + (dist * Math.cos(bearingRad)) / 111320.0
      const lon = -48.36912 + (dist * Math.sin(bearingRad)) / (111320.0 * Math.cos(-10.21101 * Math.PI / 180))

      // Criar agendamento
      const rsAg = await pool.query(`
        INSERT INTO public."P_BOAT_z_10_Saida_Emb" (
          "Cod_Emb_PB",
          "Grupo_Comp_letra",
          "Dt_Agendamento",
          "Dt_Saída",
          "Cod_Autorizado"
        ) VALUES ($1, $2, NOW() AT TIME ZONE 'America/Sao_Paulo', NOW() AT TIME ZONE 'America/Sao_Paulo', $3)
        RETURNING "ID"
      `, [pb, cota, codAutorizado])

      const agId = rsAg.rows[0].ID

      // Inserir localização - ESTRUTURA CORRETA DA TABELA
      // Campos: id(auto), agendamento_id, pb, cota, latitude, longitude, distancia_porto_m, criado_em(auto)
      await pool.query(`
        INSERT INTO public.wpp_localizacao_emb (
          agendamento_id,
          pb,
          cota,
          latitude,
          longitude,
          distancia_porto_m
        ) VALUES ($1, $2, $3, $4, $5, $6)
      `, [agId, pb, cota, lat, lon, Math.round(dist)])

      barcosCriados.push({
        pb,
        cota,
        distancia: Math.round(dist),
        latitude: lat.toFixed(6),
        longitude: lon.toFixed(6)
      })

      console.log(`   ✅ ${pb}-${cota || '?'}: ${Math.round(dist)}m (${lat.toFixed(6)}, ${lon.toFixed(6)})`)
    }

    console.log('🎉 [SIMULAÇÃO] 20 barcos criados!')

    // MODO TESTE: NÃO envia no WhatsApp automaticamente
    // Para enviar manualmente: acesse /testar-ranking
    res.json({
      sucesso: true,
      mensagem: '20 barcos simulados criados (MODO TESTE - WhatsApp DESABILITADO)',
      barcos: barcosCriados,
      rankingEnviado: false,
      aviso: '⚠️ WhatsApp DESABILITADO durante testes. Use /testar-ranking para enviar manualmente.'
    })

  } catch (erro) {
    console.error('❌ [SIMULAÇÃO] Erro:', erro)
    res.status(500).json({ sucesso: false, erro: erro.message })
  }
})

// ============================================================
// ENDPOINT DE TESTE: Forçar envio de ranking manualmente
// DESABILITADO (14/09/2026) - Até segunda ordem (depende de geolocalização)
// ============================================================
/*
app.get('/testar-ranking', async (req, res) => {
  try {
    if (!conectado || !sock) {
      return res.status(503).json({
        sucesso: false,
        erro: 'WhatsApp não conectado'
      })
    }

    console.log('🧪 [TESTE] Forçando envio de ranking...')

    // Buscar ranking atual
    const ranking = await buscarRankingAtual(pool)

    // Enviar para todos os grupos
    await atualizarRankingEmTodosGrupos(sock, pool, ranking)

    console.log('✅ [TESTE] Ranking enviado para todos os grupos!')

    res.json({
      sucesso: true,
      mensagem: 'Ranking enviado para todos os grupos!',
      totalBarcos: ranking.length
    })

  } catch (erro) {
    console.error('❌ [TESTE] Erro ao enviar ranking:', erro)
    res.status(500).json({
      sucesso: false,
      erro: erro.message
    })
  }
})
*/

app.get('/qr', async (req, res) => {
  if (conectado) return res.send('<h2>WhatsApp já conectado ✅</h2>')
  if (!qrAtual) return res.send('<h2>QR ainda não gerado... ⏳</h2>')
  const qrImage = await QRCode.toDataURL(qrAtual)
  res.send(`<h2>Escaneie o QR Code</h2><img src="${qrImage}" style="width:320px;height:320px;" />`)
})

app.get('/reset', async (req, res) => {
  conectado = false
  qrAtual = null
  iniciando = false
  await limparSessao()
  setTimeout(iniciarBot, 1000)
  res.send('<h2>Sessão resetada. Aguarde e abra /qr novamente.</h2>')
})

// Rota de debug para verificar versão do HTML servido
app.get('/versao-html', (req, res) => {
  try {
    const htmlPath = path.join(__dirname, '..', 'public', 'extrato_bancario.html')
    const conteudo = fs.readFileSync(htmlPath, 'utf-8')

    // Extrair todas as versões
    const versoes = conteudo.match(/V\.\d{12}/g) || []
    const forceUpdate = conteudo.match(/FORCE UPDATE: (\d+)/)

    res.json({
      arquivo: htmlPath,
      versoes_encontradas: versoes,
      force_update: forceUpdate ? forceUpdate[1] : null,
      tamanho_bytes: conteudo.length,
      primeiras_linhas: conteudo.split('\n').slice(0, 5),
      ultimas_linhas: conteudo.split('\n').slice(-5)
    })
  } catch (err) {
    res.status(500).json({ erro: err.message })
  }
})

app.get('/grupos', async (req, res) => {
  try {
    if (!conectado || !sock) return res.status(503).json({ erro: 'WhatsApp não conectado' })
    const grupos = await sock.groupFetchAllParticipating()
    const lista = Object.values(grupos).map(g => ({
      nome: g.subject, id: g.id, participantes: g.participants?.length || 0
    }))
    res.json(lista)
  } catch (err) {
    res.status(500).json({ erro: err.message })
  }
})

// Rota de debug para verificar arquivos na pasta public
app.get('/debug-files', (req, res) => {
  const publicPath = path.join(__dirname, '..', 'public')

  try {
    const files = fs.readdirSync(publicPath)
    res.json({
      cwd: process.cwd(),
      __dirname,
      publicPath,
      filesExist: files,
      rastrearExists: fs.existsSync(path.join(publicPath, 'rastrear.html'))
    })
  } catch (err) {
    // Se falhou, listar o que TEM no diretório pai
    try {
      const parentDir = path.join(__dirname, '..')
      const dirFiles = fs.readdirSync(parentDir)
      res.status(500).json({
        error: err.message,
        cwd: process.cwd(),
        __dirname,
        parentDir,
        publicPath,
        filesInParent: dirFiles
      })
    } catch (err2) {
      res.status(500).json({
        error: err.message,
        error2: err2.message,
        cwd: process.cwd(),
        __dirname
      })
    }
  }
})

app.get('/rastrear', async (req, res) => {
  try {
    const rs = await pool.query(`
      WITH saidas_hoje AS (
        SELECT
          s."ID" as agendamento_id,
          s."Cod_Emb_PB" as pb,
          s."Grupo_Comp_letra" as cota,
          c."Cliente_Nome" as nome_autorizado
        FROM public."P_BOAT_z_10_Saida_Emb" s
        LEFT JOIN public."Cliente" c ON c."Codigo" = s."Cod_Autorizado"
        WHERE DATE(s."Dt_Agendamento" AT TIME ZONE 'America/Sao_Paulo') =
              (CURRENT_TIMESTAMP AT TIME ZONE 'America/Sao_Paulo')::date
          AND s."Dt_Saída" IS NOT NULL
          AND s."Dt_Retorno" IS NULL
          AND s."Dt_Desistencia" IS NULL
          AND s."Dt_Cancela_saida" IS NULL
      ),
      ultimas_posicoes AS (
        SELECT DISTINCT ON (agendamento_id)
          agendamento_id,
          latitude,
          longitude,
          distancia_porto_m,
          criado_em
        FROM public.wpp_localizacao_emb
        WHERE agendamento_id IN (SELECT agendamento_id FROM saidas_hoje)
        ORDER BY agendamento_id, criado_em DESC
      )
      SELECT
        s.*,
        p.latitude,
        p.longitude,
        p.distancia_porto_m,
        p.criado_em as ultima_atualizacao
      FROM saidas_hoje s
      LEFT JOIN ultimas_posicoes p ON p.agendamento_id = s.agendamento_id
      WHERE p.latitude IS NOT NULL
    `)

    res.json({
      sucesso: true,
      embarcacoes: rs.rows,
      timestamp: new Date().toISOString()
    })
  } catch (err) {
    res.status(500).json({ erro: err.message })
  }
})

app.get('/sincronizar-grupos-agenda', async (req, res) => {
  try {
    const resultado = await sincronizarGruposAgenda(pool, sock, conectado)
    res.json({ sucesso: true, metodo: 'GET', ...resultado })
  } catch (err) {
    res.status(500).json({ erro: err.message })
  }
})

app.post('/sincronizar-grupos-agenda', async (req, res) => {
  try {
    const resultado = await sincronizarGruposAgenda(pool, sock, conectado)
    res.json({ sucesso: true, metodo: 'POST', ...resultado })
  } catch (err) {
    res.status(500).json({ erro: err.message })
  }
})

app.get('/testar-rota-grupo', async (req, res) => {
  try {
    const pb = Number(req.query.pb)
    const cota = String(req.query.cota || '').trim().toUpperCase()
    if (!pb) return res.status(400).json({ erro: 'Informe o PB. Exemplo: /testar-rota-grupo?pb=576&cota=X4' })

    const rsCota = await pool.query(
      `SELECT pb, cota, nomegrupowpp, grupowppid FROM public.wpp_grupos_agenda
        WHERE pb = $1 AND UPPER(COALESCE(cota, '')) = UPPER($2) LIMIT 1`,
      [pb, cota]
    )
    if (rsCota.rowCount > 0) return res.json({ encontrado: true, tipo: 'cota', pb, cota, grupo: rsCota.rows[0] })

    const rsGeral = await pool.query(
      `SELECT pb, cota, nomegrupowpp, grupowppid FROM public.wpp_grupos_agenda
        WHERE pb = $1 AND cota IS NULL LIMIT 1`,
      [pb]
    )
    if (rsGeral.rowCount > 0) return res.json({ encontrado: true, tipo: 'fallback_pb', pb, cota, grupo: rsGeral.rows[0] })

    return res.status(404).json({ encontrado: false, pb, cota, erro: 'Nenhum grupo encontrado para este PB/Cota' })
  } catch (err) {
    res.status(500).json({ erro: err.message })
  }
})

app.post('/fila', async (req, res) => {
  try {
    const { grupo_id, mensagem } = req.body
    if (!grupo_id || !mensagem) return res.status(400).json({ erro: 'grupo_id e mensagem são obrigatórios' })
    await pool.query(
      `INSERT INTO public.wpp_fila_agenda (grupo_id, mensagem, status, criado_em)
       VALUES ($1, $2, 'pendente', NOW() AT TIME ZONE 'America/Sao_Paulo')`,
      [grupo_id, mensagem]
    )
    res.json({ sucesso: true })
  } catch (err) {
    res.status(500).json({ erro: err.message })
  }
})

app.post('/enviar-grupo', async (req, res) => {
  try {
    if (!conectado || !sock) return res.status(503).json({ erro: 'WhatsApp não conectado' })
    const { grupoId, mensagem } = req.body
    if (!grupoId || !mensagem) return res.status(400).json({ erro: 'grupoId e mensagem são obrigatórios' })
    await sock.sendMessage(grupoId, { text: mensagem })
    res.json({ sucesso: true, destino: grupoId })
  } catch (err) {
    res.status(500).json({ erro: err.message })
  }
})

app.post('/enviar-jid', async (req, res) => {
  try {
    if (!conectado || !sock) return res.status(503).json({ erro: 'WhatsApp não conectado' })
    const { jid, mensagem } = req.body
    if (!jid || !mensagem) return res.status(400).json({ erro: 'jid e mensagem são obrigatórios' })

    let jidFinal = jid
    // Para privados (@s.whatsapp.net), resolve via onWhatsApp para obter JID correto (@lid ou @s.whatsapp.net)
    if (!jid.endsWith('@g.us')) {
      const tel = jid.replace(/@.*$/, '')
      try {
        const [r] = await sock.onWhatsApp(tel)
        if (r?.exists) {
          jidFinal = r.jid
          console.log(`[enviar-jid] JID resolvido: ${jid} → ${jidFinal}`)
        } else {
          console.warn(`[enviar-jid] Número ${tel} não encontrado no WhatsApp`)
        }
      } catch (errOW) {
        console.warn(`[enviar-jid] onWhatsApp falhou para ${tel}:`, errOW.message)
      }
    }

    const sentMsg = await sock.sendMessage(jidFinal, { text: mensagem })

    // Log para debug: verificar se sentMsg contém JID real diferente
    console.log(`[enviar-jid] Enviado para: ${jidFinal}`)
    console.log(`[enviar-jid] sentMsg.key.remoteJid: ${sentMsg.key?.remoteJid}`)

    // Verificar se o JID da confirmação é diferente do enviado
    const jidConfirmado = sentMsg.key?.remoteJid || jidFinal

    res.json({
      sucesso: true,
      destino: jidFinal,
      jid_confirmado: jidConfirmado,  // ← Novo campo!
      messageKey: sentMsg.key
    })
  } catch (err) {
    res.status(500).json({ erro: err.message })
  }
})

// Endpoint para enviar sticker/figurinha
app.post('/enviar-sticker', async (req, res) => {
  try {
    if (!conectado || !sock) return res.status(503).json({ erro: 'WhatsApp não conectado' })
    const { jid, stickerBase64 } = req.body

    if (!jid || !stickerBase64) {
      return res.status(400).json({ erro: 'jid e stickerBase64 são obrigatórios' })
    }

    // Converter base64 para buffer
    const stickerBuffer = Buffer.from(stickerBase64, 'base64')

    // Enviar sticker
    const sentMsg = await sock.sendMessage(jid, {
      sticker: stickerBuffer
    })

    console.log(`[enviar-sticker] Sticker enviado para ${jid}`)
    res.json({ sucesso: true, destino: jid, messageKey: sentMsg.key })

  } catch (err) {
    console.error(`[enviar-sticker] Erro: ${err.message}`)
    res.status(500).json({ erro: err.message })
  }
})

// Endpoint para fixar mensagem em grupo
app.post('/fixar-mensagem', async (req, res) => {
  try {
    if (!conectado || !sock) return res.status(503).json({ erro: 'WhatsApp não conectado' })
    const { jid, messageKey } = req.body

    if (!jid) return res.status(400).json({ erro: 'jid é obrigatório' })
    if (!jid.endsWith('@g.us')) return res.status(400).json({ erro: 'Apenas grupos podem ter mensagens fixadas' })

    // Se messageKey foi passado, usar ele; senão precisamos do id da mensagem
    let key = messageKey
    if (!key) {
      return res.status(400).json({ erro: 'messageKey é obrigatório (objeto com remoteJid, fromMe, id)' })
    }

    // Fixar a mensagem
    await sock.sendMessage(jid, {
      pin: key
    })

    console.log(`[fixar-mensagem] Mensagem fixada no grupo ${jid}`)
    res.json({ sucesso: true, grupoId: jid })

  } catch (err) {
    console.error(`[fixar-mensagem] Erro: ${err.message}`)
    res.status(500).json({ erro: err.message })
  }
})

app.get('/botao_agenda_todos', async (req, res) => {
  try {
    if (!conectado || !sock) return res.status(503).json({ erro: 'WhatsApp não conectado' })
    const grupoId = '120363330197701730@g.us'
    const linkAgenda = 'https://allmaxcalendar.vercel.app/egfxddachch'
    await sock.sendMessage(grupoId, {
      text: `📅 *Agenda disponível*\n\nClique abaixo para acessar:\n\n${linkAgenda}`
    })
    res.json({ sucesso: true, tipo: 'link_clicavel', destino: grupoId, link: linkAgenda })
  } catch (err) {
    res.status(500).json({ erro: err.message })
  }
})



app.post('/grupos/renomear', (req, res) => {
  handleAlterarGrupo(req, res, () => sock, () => conectado)
})

app.post('/grupos/alterar', (req, res) => {
  handleAlterarGrupo(req, res, () => sock, () => conectado)
})

app.post('/grupos/colaboradores/grupo', (req, res) => {
  handleColaboradoresGrupo(req, res, () => sock, () => conectado)
})

app.post('/grupos/colaboradores/todos', (req, res) => {
  handleColaboradoresTodos(req, res, () => sock, () => conectado)
})

app.post('/grupos/titular', (req, res) => {
  handleAdicionarTitular(req, res, () => sock, () => conectado)
})

app.post('/criar-ou-atualizar-grupo', (req, res) => {
  handleCriarOuAtualizarGrupo(req, res, () => sock, () => conectado)
})

// ============================================================
// ENDPOINT: Health check
// V.2606051350
// ============================================================
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    version: 'V.2606051350',
    timestamp: new Date().toISOString(),
    rotas: [
      '/api/health',
      '/api/grupo-padrao/:pb'
    ]
  })
})

// ============================================================
// ENDPOINT: Buscar padrão de grupo (numérico ou letra) por proprietário
// V.2606051250
// ============================================================
const cachePadraoPorPB = new Map()

app.get('/api/grupo-padrao/:pb', async (req, res) => {
  try {
    console.log(`[API] 🔍 Requisição GET /api/grupo-padrao/${req.params.pb}`)
    const pb = parseInt(req.params.pb)

    if (isNaN(pb)) {
      console.log(`[API] ❌ PB inválido: ${req.params.pb}`)
      return res.status(400).json({ erro: 'PB inválido' })
    }

    // 1. Verificar cache
    if (cachePadraoPorPB.has(pb)) {
      const padrao = cachePadraoPorPB.get(pb)
      console.log(`[CACHE] ✅ Hit para PB ${pb}: ${padrao}`)
      return res.json({
        sucesso: true,
        padrao: padrao,
        proprietario: null,
        cache: true
      })
    }

    // 2. Buscar proprietário no banco (fonte da verdade)
    console.log(`[CACHE] ⏳ Miss para PB ${pb}, consultando proprietário...`)
    const rs = await pool.query(`
      SELECT "Cod_Cliente"
      FROM "P_BOAT_1_Embarcacao"
      WHERE "Num_PB" = $1
      LIMIT 1
    `, [pb])

    console.log(`[QUERY] 📊 Resultado: ${rs.rowCount} linha(s) encontrada(s)`)

    if (rs.rowCount === 0) {
      console.log(`[CACHE] ❌ PB ${pb} não encontrado no banco`)
      return res.status(404).json({ erro: 'Embarcação não encontrada' })
    }

    const codProprietario = rs.rows[0].Cod_Cliente
    console.log(`[QUERY] 👤 Proprietário encontrado: ${codProprietario}`)

    // 3. Definir padrão baseado no proprietário
    let padrao
    if (codProprietario === 4255) {
      // ALLMAX → grupos com letra (E1, K2, A1, etc)
      padrao = 'letra'
      console.log(`[PADRÃO] ✅ ALLMAX detectado (4255) → padrão: LETRA`)
    } else {
      // SUMMER e outros → grupos numéricos (11, 22, 33, etc)
      padrao = 'numerico'
      console.log(`[PADRÃO] ✅ SUMMER ou outro (${codProprietario}) → padrão: NUMÉRICO`)
    }

    // 4. Armazenar em cache
    cachePadraoPorPB.set(pb, padrao)
    console.log(`[CACHE] 💾 Armazenado PB ${pb} → padrão "${padrao}"`)

    res.json({
      sucesso: true,
      padrao,
      proprietario: codProprietario,
      cache: false
    })

  } catch (err) {
    console.error('[API] Erro ao buscar padrão:', err)
    res.status(500).json({ erro: err.message })
  }
})

// ============================================================
// ENDPOINT: Previsão do tempo para WEB
// V.2606041440
// ============================================================
app.post('/previsao', async (req, res) => {
  try {
    console.log('[PREVISAO_WEB] Requisição recebida:', req.body)

    const { diasAFrente = 0 } = req.body

    // Validar dias à frente (0 a 15)
    if (typeof diasAFrente !== 'number' || diasAFrente < 0 || diasAFrente > 15) {
      console.log('[PREVISAO_WEB] Validação falhou:', diasAFrente)
      return res.status(400).json({ erro: 'diasAFrente deve estar entre 0 e 15' })
    }

    console.log('[PREVISAO_WEB] Buscando previsão para diasAFrente:', diasAFrente)
    const previsao = await obterPrevisaoNavegacao(diasAFrente, diasAFrente === 0)

    console.log('[PREVISAO_WEB] Previsão obtida, tamanho:', previsao?.length || 0)
    res.json({ sucesso: true, previsao })
  } catch (err) {
    console.error('[PREVISAO_WEB] Erro:', err.message)
    console.error('[PREVISAO_WEB] Stack:', err.stack)
    res.status(500).json({ erro: err.message })
  }
})

app.post('/previsao/teste', async (req, res) => {
  try {
    if (!conectado || !sock) return res.status(503).json({ erro: 'WhatsApp não conectado' })
    const { grupowppid } = req.body
    if (!grupowppid) return res.status(400).json({ erro: 'grupowppid é obrigatório' })
    const previsao = await obterPrevisaoNavegacao(0, true)
    await sock.sendMessage(grupowppid, { text: previsao })
    res.json({ sucesso: true, enviado: grupowppid })
  } catch (err) {
    res.status(500).json({ erro: err.message })
  }
})

// ============================================================
// ROTAS SUMMERMAX - ORÇAMENTOS
// V.2606210835
// ============================================================
import {
  listarEmbarcacoes,
  buscarCotistas,
  buscarEmbarcacaoCompleta,
  listarOrcamentos,
  criarOrcamento
} from '../api/orcamentos.js'

app.get('/api/orcamentos/embarcacoes', listarEmbarcacoes)
app.get('/api/orcamentos/embarcacao/:num_pb/cotistas', buscarCotistas)
app.get('/api/orcamentos/embarcacao/:num_pb/completa', buscarEmbarcacaoCompleta)
app.get('/api/orcamentos', listarOrcamentos)
app.post('/api/orcamentos', criarOrcamento)

// ============================================================
// INICIALIZAÇÃO
// ============================================================

// Detectar ambiente Railway
const AMBIENTE = process.env.RAILWAY_ENVIRONMENT || 'development'
const IS_PRODUCTION = AMBIENTE === 'production'

console.log(`🔧 Ambiente detectado: ${AMBIENTE}`)
console.log(`📋 Cron jobs: ${IS_PRODUCTION ? 'ATIVADOS' : 'DESATIVADOS (apenas em production)'}`)

app.listen(PORT, () => {
  console.log(`🌐 Servidor rodando na porta ${PORT}`)
  inicializarSistemaBancario()
  iniciarBot()

  // ============================================================
  // CRON JOBS - APENAS EM PRODUCTION
  // ============================================================
  if (IS_PRODUCTION) {
    // Processamento de fila a cada 10 segundos
    setInterval(async () => {
      processandoFila = true
      await processarFila(pool, sock, conectado, {
        onEnviado: () => { ultimaMensagemEnviadaEm = new Date().toISOString() },
        onErro: (msg) => { ultimaFalhaEnvioEm = new Date().toISOString(); erroUltimoEnvio = msg }
      }).catch(console.error)
      processandoFila = false
    }, 10000)

    // Alerta HM às 8:30h
    let alertaHMUltimaData = ''
    setInterval(async () => {
      const agora = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Sao_Paulo' }))
      const hora   = agora.getHours()
      const minuto = agora.getMinutes()
      const hoje   = agora.toISOString().slice(0, 10)

      if (hora === 8 && minuto === 30 && alertaHMUltimaData !== hoje) {
        alertaHMUltimaData = hoje
        console.log('[HM_PENDENTE] Iniciando verificação diária das 8:30h...')
        await enviarAlertasHMRetornoPendente(pool, sock, conectado).catch(console.error)
      }
    }, 60000)

    // Sistema 70m: Verificação periódica a cada 5 minutos
    // DESABILITADO (14/09/2026) - Até segunda ordem
    /*
    setInterval(async () => {
      if (!conectado || !sock) return
      try {
        await verificarPosicoes70Metros(sock, pool, aguardandoConfirmacao70m)
      } catch (erro) {
        console.error('❌ Erro na verificação 70m:', erro)
      }
    }, 5 * 60 * 1000) // 5 minutos
    */

    // ✅ REABILITADO - Cache evita duplicatas (05/06/2026 20:11)
    // Previsão diária às 8h
    let previsaoDiariaUltimaData = ''
    setInterval(async () => {
      const agora = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Sao_Paulo' }))
      const hora  = agora.getHours()
      const hoje  = agora.toISOString().slice(0, 10)
      if (hora === 8 && previsaoDiariaUltimaData !== hoje) {
        previsaoDiariaUltimaData = hoje
        console.log('[PREVISAO] Iniciando envio diário das 8h...')
        await enviarPrevisaoDiaria(pool, sock, conectado).catch(console.error)
      }
    }, 60000)
    console.log('✅ [PREVISAO] Envio automático às 8h ATIVO (cache evita duplicatas)')

    // Importação de feriados - todo dia 1 às 06:00h
    let importacaoFeriadosUltimoMes = ''
    setInterval(async () => {
      const agora = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Sao_Paulo' }))
      const dia    = agora.getDate()
      const hora   = agora.getHours()
      const minuto = agora.getMinutes()
      const mesAno = agora.toISOString().slice(0, 7) // YYYY-MM

      if (dia === 1 && hora === 6 && minuto === 0 && importacaoFeriadosUltimoMes !== mesAno) {
        importacaoFeriadosUltimoMes = mesAno
        console.log('[FERIADOS] Iniciando importação mensal automática...')
        await executarImportacaoFeriados().catch(console.error)
      }
    }, 60000) // Verifica a cada 1 minuto
    console.log('✅ [FERIADOS] Importação automática todo dia 1 às 06:00h ATIVA')

    // Verificação de posições expiradas (localização)
    // DESABILITADO (14/09/2026) - Até segunda ordem
    /*
    let intervaloPosicoes = null

    async function verificarEAgendar() {
      try {
        if (!conectado || !sock) return

        const resultado = await verificarPosicoesExpiradas(sock, pool).catch(err => {
          console.error('[EXPIRAÇÃO] Erro na verificação:', err.message)
          return { temFilaAtiva: true, expirados: 0 }
        })

        if (!resultado) {
          console.error('[EXPIRAÇÃO] Resultado undefined - ignorando')
          return
        }

        if (!resultado.temFilaAtiva && intervaloPosicoes) {
          // Fila vazia - dorme
          console.log('[EXPIRAÇÃO] Fila vazia - pausando verificações')
          clearInterval(intervaloPosicoes)
          intervaloPosicoes = null
        } else if (resultado.temFilaAtiva && !intervaloPosicoes) {
          // Fila ativa mas intervalo não está rodando - reativar
          console.log('[EXPIRAÇÃO] Fila ativa - ativando verificações a cada 1 min')
          intervaloPosicoes = setInterval(verificarEAgendar, 60000) // 1 minuto
        }
      } catch (error) {
        console.error('[EXPIRAÇÃO] Erro crítico:', error.message)
        console.error('[EXPIRAÇÃO] Stack:', error.stack)
      }
    }

    // Primeira verificação após 1 minuto de boot
    setTimeout(verificarEAgendar, 60000)
    */

    console.log('✅ Cron jobs iniciados (production)')
  } else {
    console.log('⚠️ Cron jobs desabilitados (ambiente: ' + AMBIENTE + ')')
  }
})

