'use strict'
const crypto = require('crypto')
const checkRole = require('../utils/checkRole')
const bucksbox = require('../services/bucksboxService')

// BucksBox UPI QR for the POS (mounted at /api/upi).
//
// Everything that touches BucksBox happens here, on the server:
//   - the Client ID + Key live in UpiGatewayConfig and are never sent to a client;
//   - the POS asks for a dynamic QR for an amount (POST /qr) and shows the image;
//   - the POS polls POST /transactions/:id/verify, and the server asks BucksBox
//     (UpiStatus) - a transaction only becomes SUCCESS on BucksBox's own answer;
//   - POS checkout (/api/pos/checkout with upiTransactionId) then turns a SUCCESS
//     transaction into the sale's UPI payment, once.
// So a client can never mark a payment as received by itself.

const CASHIERS = ['ADMIN', 'SUPERADMIN', 'BRANCHADMIN']
const UPI_ADMINS = ['ADMIN', 'SUPERADMIN', 'BRANCHADMIN']
const COMPANY_ADMINS = ['ADMIN', 'SUPERADMIN']
const MAX_QR_AMOUNT = 100000 // UPI P2M per-transaction ceiling
const round2 = (n) => Math.round(n * 100) / 100

// Unique per QR - a regenerated QR must never reuse a gateway order id.
const newGatewayOrderId = () =>
  `POS${Date.now().toString(36).toUpperCase()}${crypto.randomBytes(3).toString('hex').toUpperCase()}`

module.exports = async function (fastify) {
  const prisma = fastify.prisma
  const httpError = (message, statusCode) => Object.assign(new Error(message), { statusCode })

  const sendError = (req, reply, err, fallback) => {
    if (!err.statusCode || err.statusCode >= 500) req.log.error(err)
    return reply.code(err.statusCode || 500).send({ statusCode: '99', message: err.statusCode ? err.message : fallback })
  }

  const companyIdOf = (req) => req.companyId || req.user?.companyId

  // The branch a request acts on. BRANCHADMIN is pinned to their own branch;
  // others may pass ?branchId / body.branchId, checked against their company.
  async function requestBranch(req, { required = false } = {}) {
    const branchId = req.user?.role === 'BRANCHADMIN'
      ? req.user.branchId
      : req.query?.branchId || req.body?.branchId || null
    if (!branchId) {
      if (required) throw httpError('branchId is required', 400)
      return null
    }
    const branch = await prisma.branch.findFirst({
      where: { id: branchId, companyId: companyIdOf(req) },
      select: { id: true, name: true },
    })
    if (!branch) throw httpError('Branch not found', 404)
    return branch
  }

  /* ---------------- credentials: branch override -> company default ---------------- */

  const companyRow = (companyId) => prisma.upiGatewayConfig.findFirst({ where: { companyId, branchId: null } })
  const branchRow = (companyId, branchId) =>
    branchId ? prisma.upiGatewayConfig.findFirst({ where: { companyId, branchId } }) : null

  // -> { scope: 'branch' | 'company', creds } or null.
  async function resolveUpi(companyId, branchId) {
    const b = await branchRow(companyId, branchId)
    if (b) return { scope: 'branch', creds: bucksbox.credentialsFrom(b) }
    const c = await companyRow(companyId)
    return c ? { scope: 'company', creds: bucksbox.credentialsFrom(c) } : null
  }

  async function requireCreds(companyId, branchId) {
    const resolved = await resolveUpi(companyId, branchId)
    if (!resolved) throw httpError('UPI QR is not set up. Add a BucksBox Client ID and Key under Settings > Payments.', 400)
    return resolved.creds
  }

  /* ---------------- setup ---------------- */

  // What the POS needs to decide whether to offer gateway QR. No secrets.
  fastify.get('/config', { preHandler: checkRole(...CASHIERS) }, async (req, reply) => {
    try {
      const branch = await requestBranch(req)
      const resolved = await resolveUpi(companyIdOf(req), branch?.id)
      return reply.send({
        statusCode: '00',
        message: resolved ? 'UPI QR is set up' : 'UPI QR is not set up',
        data: resolved ? { enabled: true, environment: resolved.creds.environment, scope: resolved.scope } : { enabled: false },
      })
    } catch (err) {
      return sendError(req, reply, err, 'Failed to fetch UPI config')
    }
  })

  const setupView = (row) =>
    row
      ? { configured: true, environment: row.environment, clientId: row.clientId, keyHint: `••••${row.keySecret.slice(-4)}`, updatedAt: row.updatedAt }
      : { configured: false }

  // Saved setup for the settings form: company default + this branch's
  // override. Client ID and a masked key hint only.
  fastify.get('/setup', { preHandler: checkRole(...UPI_ADMINS) }, async (req, reply) => {
    try {
      const companyId = companyIdOf(req)
      const branch = await requestBranch(req)
      const [c, b] = await Promise.all([companyRow(companyId), branchRow(companyId, branch?.id)])
      return reply.send({
        statusCode: '00',
        message: 'UPI QR setup fetched',
        data: {
          company: setupView(c),
          branch: branch ? { id: branch.id, name: branch.name, ...setupView(b) } : null,
          effective: b ? 'branch' : c ? 'company' : null,
          canEditCompany: COMPANY_ADMINS.includes(req.user.role),
        },
      })
    } catch (err) {
      return sendError(req, reply, err, 'Failed to fetch UPI QR setup')
    }
  })

  // scope 'company' (default for every branch; ADMIN/SUPERADMIN) or 'branch'.
  async function setupTarget(req) {
    const scope = (req.body?.scope ?? req.query?.scope) === 'branch' ? 'branch' : 'company'
    if (scope === 'company') {
      if (!COMPANY_ADMINS.includes(req.user.role)) throw httpError('Only an admin can change the company-wide UPI setup', 403)
      return { scope, branch: null }
    }
    return { scope, branch: await requestBranch(req, { required: true }) }
  }

  const targetRow = (companyId, target) =>
    target.scope === 'company' ? companyRow(companyId) : branchRow(companyId, target.branch.id)

  // Body { environment, clientId, key? }. A blank key reuses the saved one
  // (the form never shows the key back).
  async function setupCredentials(req, target) {
    const { environment, clientId, key } = req.body || {}
    if (!bucksbox.GATEWAY_URLS[environment]) throw httpError('environment must be staging or production', 400)
    const id = typeof clientId === 'string' ? clientId.trim() : ''
    if (!id || id.length > 200) throw httpError('Client ID is required', 400)
    let secret = typeof key === 'string' ? key.trim() : ''
    if (!secret) {
      const saved = await targetRow(companyIdOf(req), target)
      if (!saved) throw httpError('Key is required', 400)
      secret = saved.keySecret
    }
    if (!bucksbox.isValidKey(secret)) throw httpError('Key must be 64 hex characters or a base64 32-byte key', 400)
    return { environment, clientId: id, key: secret }
  }

  // A BucksBox merchant belongs to one company.
  async function assertClientIdNotTaken(companyId, clientId) {
    const other = await prisma.upiGatewayConfig.findFirst({ where: { clientId, NOT: { companyId } }, select: { id: true } })
    if (other) throw httpError('This BucksBox Client ID is already connected to another account', 409)
  }

  fastify.post('/setup/test', { preHandler: checkRole(...UPI_ADMINS) }, async (req, reply) => {
    try {
      const target = await setupTarget(req)
      const result = await bucksbox.testCredentials(await setupCredentials(req, target))
      return reply.send({ statusCode: result.ok ? '00' : '01', message: result.message, data: result })
    } catch (err) {
      return sendError(req, reply, err, 'Connection test failed')
    }
  })

  // Tested with BucksBox before saving, so a typo can't break the counter.
  fastify.put('/setup', { preHandler: checkRole(...UPI_ADMINS) }, async (req, reply) => {
    try {
      const companyId = companyIdOf(req)
      const target = await setupTarget(req)
      const creds = await setupCredentials(req, target)
      await assertClientIdNotTaken(companyId, creds.clientId)
      const test = await bucksbox.testCredentials(creds)
      if (!test.ok) return reply.code(400).send({ statusCode: '01', message: test.message })

      const data = { environment: creds.environment, clientId: creds.clientId, keySecret: creds.key }
      const existing = await targetRow(companyId, target)
      const row = existing
        ? await prisma.upiGatewayConfig.update({ where: { id: existing.id }, data })
        : await prisma.upiGatewayConfig.create({ data: { companyId, branchId: target.branch?.id ?? null, ...data } })

      return reply.send({
        statusCode: '00',
        message: target.scope === 'company' ? 'UPI QR setup saved' : `UPI QR setup saved for ${target.branch.name}`,
        data: { scope: target.scope, branchId: target.branch?.id || null, ...setupView(row) },
      })
    } catch (err) {
      return sendError(req, reply, err, 'Failed to save UPI QR setup')
    }
  })

  // ?scope=company|branch&branchId=. Removing a branch override falls back to
  // the company default.
  fastify.delete('/setup', { preHandler: checkRole(...UPI_ADMINS) }, async (req, reply) => {
    try {
      const companyId = companyIdOf(req)
      const target = await setupTarget(req)
      await prisma.upiGatewayConfig.deleteMany({ where: { companyId, branchId: target.branch?.id ?? null } })
      return reply.send({ statusCode: '00', message: 'UPI QR setup removed' })
    } catch (err) {
      return sendError(req, reply, err, 'Failed to remove UPI QR setup')
    }
  })

  /* ---------------- QR payments ---------------- */

  const txnView = (t) => ({
    id: t.id,
    status: t.status,
    amount: t.amount,
    gatewayOrderId: t.gatewayOrderId,
    transId: t.transId,
    rrn: t.rrn,
    payerVpa: t.payerVpa,
    message: t.message,
    invoiceId: t.invoiceId,
    createdAt: t.createdAt,
  })

  // Static QR (customer types the amount). Nothing to verify - the sale is
  // recorded with the reference the cashier sees in the customer's UPI app.
  fastify.post('/static-qr', { preHandler: checkRole(...CASHIERS) }, async (req, reply) => {
    try {
      const branch = await requestBranch(req)
      const qr = await bucksbox.generateQr(await requireCreds(companyIdOf(req), branch?.id), {})
      return reply.send({ statusCode: '00', message: 'Static UPI QR generated', data: { qrImage: qr.qrImage } })
    } catch (err) {
      return sendError(req, reply, err, 'Failed to generate the UPI QR')
    }
  })

  // Body { amount, branchId? } -> a dynamic QR for exactly that amount.
  fastify.post('/qr', { preHandler: checkRole(...CASHIERS) }, async (req, reply) => {
    try {
      const companyId = companyIdOf(req)
      const amount = round2(Number(req.body?.amount))
      if (!Number.isFinite(amount) || amount < 1) throw httpError('Amount must be at least 1', 400)
      if (amount > MAX_QR_AMOUNT) throw httpError(`UPI QR amount cannot exceed ${MAX_QR_AMOUNT}`, 400)

      const branch = await requestBranch(req)
      const creds = await requireCreds(companyId, branch?.id)
      const gatewayOrderId = newGatewayOrderId()
      const qr = await bucksbox.generateQr(creds, { amount, orderId: gatewayOrderId })
      if (!qr.transId) throw httpError('BucksBox did not return a transaction reference for the QR', 502)

      const txn = await prisma.upiTransaction.create({
        data: {
          companyId,
          branchId: branch?.id ?? null,
          amount,
          gatewayOrderId,
          transId: qr.transId,
          createdById: req.user?.id || null,
        },
      })
      return reply.send({
        statusCode: '00',
        message: 'UPI QR generated',
        data: { ...txnView(txn), qrImage: qr.qrImage, environment: creds.environment },
      })
    } catch (err) {
      return sendError(req, reply, err, 'Failed to generate the UPI QR')
    }
  })

  /* ---------------- Android: @bucksbox/capacitor-sdk native QR ----------------
   * The native screen generates and shows the QR on the device, so it needs
   * the branch's credentials (handed over per payment, held in memory only).
   * What it reports back is NOT trusted: the app sends the widget's txnRefNo
   * and the server confirms that QR with BucksBox (UpiStatus) for the exact
   * amount, exactly like a server-generated QR. Each BucksBox trans_id can
   * pay one transaction only (unique), so one real payment can't be reused.
   */

  // Body { amount, branchId? } -> { id, gatewayOrderId, amount, credentials }.
  fastify.post('/sdk-session', { preHandler: checkRole(...CASHIERS) }, async (req, reply) => {
    try {
      const companyId = companyIdOf(req)
      const amount = round2(Number(req.body?.amount))
      if (!Number.isFinite(amount) || amount < 1) throw httpError('Amount must be at least 1', 400)
      if (amount > MAX_QR_AMOUNT) throw httpError(`UPI QR amount cannot exceed ${MAX_QR_AMOUNT}`, 400)

      const branch = await requestBranch(req)
      const creds = await requireCreds(companyId, branch?.id)
      const txn = await prisma.upiTransaction.create({
        data: {
          companyId,
          branchId: branch?.id ?? null,
          amount,
          gatewayOrderId: newGatewayOrderId(),
          createdById: req.user?.id || null,
        },
      })
      return reply.send({
        statusCode: '00',
        message: 'UPI session started',
        data: { ...txnView(txn), credentials: creds },
      })
    } catch (err) {
      return sendError(req, reply, err, 'Failed to start the UPI payment')
    }
  })

  // Body { txnRefNo?, orderId? } = what the native screen reported. Binds the
  // QR to this transaction, then asks BucksBox for its real status.
  fastify.post('/transactions/:id/sdk-result', { preHandler: checkRole(...CASHIERS) }, async (req, reply) => {
    try {
      let txn = await findTxn(req)
      const txnRefNo = typeof req.body?.txnRefNo === 'string' ? req.body.txnRefNo.trim().slice(0, 100) : ''
      const orderId = typeof req.body?.orderId === 'string' ? req.body.orderId : ''

      if (txn.status === 'PENDING' && txnRefNo && txnRefNo !== txn.transId) {
        // The screen generates with our gatewayOrderId ("-2", "-3"… after
        // "Generate New QR"); a result for any other order isn't this session's.
        if (orderId && orderId !== txn.gatewayOrderId && !orderId.startsWith(`${txn.gatewayOrderId}-`)) {
          throw httpError('This UPI result belongs to a different payment session', 400)
        }
        try {
          await prisma.upiTransaction.updateMany({ where: { id: txn.id, status: 'PENDING' }, data: { transId: txnRefNo } })
        } catch (e) {
          if (e.code === 'P2002') throw httpError('This UPI reference is already used by another payment', 409)
          throw e
        }
        txn = await prisma.upiTransaction.findUnique({ where: { id: txn.id } })
      }

      txn = await refreshFromGateway(txn)

      // No QR was ever shown (generation failed / closed while loading): nothing
      // can be paid on this session, close it.
      if (txn.status === 'PENDING' && !txn.transId) {
        await prisma.upiTransaction.updateMany({
          where: { id: txn.id, status: 'PENDING' },
          data: { status: 'CANCELLED', message: (req.body?.message && String(req.body.message).slice(0, 300)) || 'No UPI QR was generated' },
        })
        txn = await prisma.upiTransaction.findUnique({ where: { id: txn.id } })
      }
      return reply.send({ statusCode: '00', message: txn.message || txn.status, data: txnView(txn) })
    } catch (err) {
      return sendError(req, reply, err, 'Failed to check the UPI payment')
    }
  })

  async function findTxn(req) {
    const txn = await prisma.upiTransaction.findFirst({ where: { id: req.params.id, companyId: companyIdOf(req) } })
    if (!txn) throw httpError('UPI transaction not found', 404)
    if (req.user?.role === 'BRANCHADMIN' && txn.branchId && txn.branchId !== req.user.branchId) {
      throw httpError('UPI transaction not found', 404)
    }
    return txn
  }

  // Asks BucksBox for the status of a PENDING transaction and stores the
  // answer. SUCCESS only for an explicit SUCCESS for the full amount.
  async function refreshFromGateway(txn) {
    if (txn.status !== 'PENDING' || !txn.transId) return txn
    const creds = await requireCreds(txn.companyId, txn.branchId)
    const status = await bucksbox.upiStatus(creds, txn.transId)
    const raw = status.raw ? JSON.stringify(status.raw).slice(0, 4000) : undefined
    const common = { rrn: status.rrn, payerVpa: status.payerVpa, rawResponse: raw }

    let data = null
    if (status.state === 'paid') {
      const paid = status.amount
      data = paid == null || Math.abs(paid - txn.amount) <= 0.01
        ? { status: 'SUCCESS', message: 'UPI payment received', ...common }
        : { status: 'REVIEW', message: `BucksBox reports ${paid} received but ${txn.amount} was requested`, ...common }
    } else if (status.state === 'failed') {
      data = { status: 'FAILED', message: status.message || 'UPI payment failed', ...common }
    }
    if (!data) return { ...txn, message: status.message || txn.message }

    // Only move a row that is still PENDING (two pollers can race).
    await prisma.upiTransaction.updateMany({ where: { id: txn.id, status: 'PENDING' }, data })
    return prisma.upiTransaction.findUnique({ where: { id: txn.id } })
  }

  fastify.post('/transactions/:id/verify', { preHandler: checkRole(...CASHIERS) }, async (req, reply) => {
    try {
      const txn = await refreshFromGateway(await findTxn(req))
      return reply.send({ statusCode: '00', message: txn.message || txn.status, data: txnView(txn) })
    } catch (err) {
      return sendError(req, reply, err, 'Failed to check the UPI payment')
    }
  })

  // Body { reason: 'cancelled' | 'timeout' }. Checks BucksBox one last time
  // first, so a payment that landed just as the cashier closed the QR is kept.
  fastify.post('/transactions/:id/cancel', { preHandler: checkRole(...CASHIERS) }, async (req, reply) => {
    try {
      let txn = await refreshFromGateway(await findTxn(req))
      if (txn.status === 'PENDING') {
        const expired = req.body?.reason === 'timeout'
        await prisma.upiTransaction.updateMany({
          where: { id: txn.id, status: 'PENDING' },
          data: {
            status: expired ? 'EXPIRED' : 'CANCELLED',
            message: expired ? 'No payment confirmed before the QR timed out' : 'QR closed before the payment was confirmed',
          },
        })
        txn = await prisma.upiTransaction.findUnique({ where: { id: txn.id } })
      }
      return reply.send({ statusCode: '00', message: txn.message || txn.status, data: txnView(txn) })
    } catch (err) {
      return sendError(req, reply, err, 'Failed to cancel the UPI QR')
    }
  })

  fastify.get('/transactions/:id', { preHandler: checkRole(...CASHIERS) }, async (req, reply) => {
    try {
      return reply.send({ statusCode: '00', message: 'UPI transaction fetched', data: txnView(await findTxn(req)) })
    } catch (err) {
      return sendError(req, reply, err, 'Failed to fetch the UPI transaction')
    }
  })

  // ?status=SUCCESS&unused=1 lists paid QRs not yet attached to a sale (e.g.
  // the app closed between payment and checkout) - for reconciliation.
  fastify.get('/transactions', { preHandler: checkRole(...CASHIERS) }, async (req, reply) => {
    try {
      const companyId = companyIdOf(req)
      const where = { companyId }
      if (req.user?.role === 'BRANCHADMIN') where.branchId = req.user.branchId
      if (req.query?.status) {
        const status = String(req.query.status).toUpperCase()
        if (!['PENDING', 'SUCCESS', 'FAILED', 'EXPIRED', 'CANCELLED', 'REVIEW'].includes(status)) throw httpError('Unknown status', 400)
        where.status = status
      }
      if (req.query?.unused) where.invoiceId = null
      const take = Math.min(Number(req.query?.limit) || 50, 200)
      const rows = await prisma.upiTransaction.findMany({ where, orderBy: { createdAt: 'desc' }, take })
      return reply.send({ statusCode: '00', message: 'UPI transactions fetched', data: rows.map(txnView) })
    } catch (err) {
      return sendError(req, reply, err, 'Failed to fetch UPI transactions')
    }
  })
}
