const express = require('express');
const Client = require('../models/Client');
const Notification = require('../models/Notification');
const pool = require('../db/pool');
const { authenticate, requireRole } = require('../middleware/auth');
const { logActivity, safeLog } = require('../services/activityLog');
const { chatAssigned, chatUnassigned } = require('../services/chatAssignment');

function logClientAssignment(req, client, user) {
  const who = client.name || client.phone;
  return logActivity(req, {
    category: 'asignaciones', action: user ? 'client.assign' : 'client.unassign', entityType: 'client', entityId: client.id,
    summary: user ? `Asignó el cliente ${who} a ${user.name || user.username}` : `Dejó sin asignar al cliente ${who}`,
    details: { client_phone: client.phone, assigned_to: user ? user.id : null },
  });
}

// El mismo teléfono puede estar en varias fichas con otro formato ("(809) 555-0222" y "18095550222"); el chat las
// junta y mostraba la asignación de cualquiera de ellas, así que reasignar "se devolvía" (Leandro, 2026-12-01).
// Asignar o desasignar cambia todas las fichas con los mismos últimos 10 dígitos.
async function syncDuplicatePhones(client, assignedTo) {
  const digits = String(client.phone || '').replace(/\D/g, '');
  if (digits.length < 10) return;
  await pool.query(
    `UPDATE clients SET assigned_to = $1, updated_at = NOW()
     WHERE id <> $2 AND phone IS NOT NULL AND right(regexp_replace(phone, '\\D', '', 'g'), 10) = $3
       AND assigned_to IS DISTINCT FROM $1`,
    [assignedTo, client.id, digits.slice(-10)]);
}

// Notify an employee that a chat/client was assigned to them (drives the bell badge).
async function notifyAssignment(client, assignedToUser) {
  try {
    if (!assignedToUser?.id) return;
    const label = client.name && !/^\d{10,}$/.test(client.name) ? client.name : client.phone;
    await Notification.create({
      userId: assignedToUser.id,
      type: 'assignment',
      title: '💬 Nuevo chat asignado',
      message: `Te asignaron el chat de ${label}. Revísalo en Mensajes.`,
      link: `/bot-messages?phone=${encodeURIComponent(client.phone || '')}`,
      metadata: { clientId: client.id, phone: client.phone },
    });
  } catch (err) {
    console.error('[Clients] Assignment notification error:', err.message);
  }
}

function isEmployee(role) {
  return role !== 'admin';
}

// Link existing messages (matched by phone) to a client after it is created/identified.
async function backfillMessagesClientId(clientId, phone) {
  if (!clientId || !phone) return;
  try {
    const { rowCount } = await pool.query(
      'UPDATE messages SET client_id = $1 WHERE phone = $2 AND client_id IS NULL',
      [clientId, phone]
    );
    if (rowCount > 0) {
      console.log(`[Clients] Backfilled ${rowCount} messages for client #${clientId} (${phone})`);
    }
  } catch (err) {
    console.error('[Clients] Failed to backfill messages client_id:', err.message);
  }
}

const router = express.Router();
router.use(authenticate);

router.get('/', async (req, res) => {
  try {
    let clients;
    if (isEmployee(req.user.role)) {
      clients = await Client.findByAssignedTo(req.user.id);
    } else {
      clients = await Client.findAll();
    }
    res.json({ clients });
  } catch (err) {
    console.error('List clients error:', err);
    res.status(500).json({ error: 'Failed to list clients' });
  }
});

router.get('/:id', async (req, res) => {
  try {
    const client = await Client.findById(req.params.id);
    if (!client) return res.status(404).json({ error: 'Client not found' });
    // Employee can only access assigned clients
    if (isEmployee(req.user.role) && client.assigned_to !== req.user.id) {
      return res.status(403).json({ error: 'Access denied' });
    }
    res.json({ client });
  } catch (err) {
    console.error('Get client error:', err);
    res.status(500).json({ error: 'Failed to get client' });
  }
});

router.get('/:id/summary', async (req, res) => {
  try {
    const client = await Client.findById(req.params.id);
    if (!client) return res.status(404).json({ error: 'Client not found' });

    const [cases, docs, msgs, appointments] = await Promise.all([
      pool.query('SELECT id, case_number, title, status, case_type, created_at FROM cases WHERE client_id = $1 ORDER BY created_at DESC', [client.id]),
      pool.query('SELECT COUNT(*) FROM document_requests WHERE client_id = $1', [client.id]),
      pool.query('SELECT COUNT(*) FROM messages WHERE client_id = $1', [client.id]),
      pool.query("SELECT id, date, time, type, status FROM appointments WHERE client_id = $1 AND date >= CURRENT_DATE ORDER BY date, time", [client.id]),
    ]);

    res.json({
      client,
      cases: cases.rows,
      documentCount: parseInt(docs.rows[0].count),
      messageCount: parseInt(msgs.rows[0].count),
      upcomingAppointments: appointments.rows,
    });
  } catch (err) {
    console.error('Client summary error:', err);
    res.status(500).json({ error: 'Failed to get client summary' });
  }
});

router.post('/', async (req, res) => {
  try {
    const { name, phone, email, address, notes } = req.body;
    if (!name || !phone) {
      return res.status(400).json({ error: 'name and phone are required' });
    }
    const client = await Client.create({ name, phone, email, address, notes, userId: req.user.id, nameLocked: true });
    await backfillMessagesClientId(client.id, client.phone);
    res.status(201).json({ client });
  } catch (err) {
    if (err.code === '23505') {
      return res.status(409).json({ error: 'Phone number already exists' });
    }
    console.error('Create client error:', err);
    res.status(500).json({ error: 'Failed to create client' });
  }
});

// Seguimiento automático de cotizaciones para este cliente (src/agent/followup.js). Viene apagado; lo enciende
// cualquiera del equipo.
router.get('/:id/followup', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT followup_on FROM clients WHERE id = $1', [Number(req.params.id) || 0]);
    if (!rows[0]) return res.status(404).json({ error: 'Client not found' });
    res.json({ followup_on: rows[0].followup_on === true });
  } catch (err) {
    console.error('Client followup read error:', err.code || err.message);
    res.status(500).json({ error: 'No se pudo leer el seguimiento' });
  }
});

router.put('/:id/followup', async (req, res) => {
  const on = (req.body || {}).followup_on;
  if (typeof on !== 'boolean') return res.status(400).json({ error: 'followup_on debe ser true o false' });
  try {
    const { rows } = await pool.query(
      'UPDATE clients SET followup_on = $1, updated_at = NOW() WHERE id = $2 RETURNING id, name, phone, followup_on',
      [on, Number(req.params.id) || 0]);
    if (!rows[0]) return res.status(404).json({ error: 'Client not found' });
    await safeLog(() => logActivity(req, {
      category: 'clientes', action: 'client.followup', entityType: 'client', entityId: rows[0].id,
      summary: `${on ? 'Encendió' : 'Apagó'} el seguimiento automático de ${rows[0].name || 'un cliente'}`,
    }));
    res.json({ followup_on: rows[0].followup_on });
  } catch (err) {
    console.error('Client followup update error:', err.code || err.message);
    res.status(500).json({ error: 'No se pudo guardar el seguimiento' });
  }
});

router.put('/:id', async (req, res) => {
  try {
    const { name, phone, email, address, notes } = req.body;
    const fields = {};
    if (name !== undefined) fields.name = name;
    // Nombre puesto por el equipo: queda fijo frente al nombre de perfil de WhatsApp.
    if (typeof name === 'string' && name.trim()) fields.name_locked = true;
    if (phone !== undefined) fields.phone = phone;
    if (email !== undefined) fields.email = email;
    if (address !== undefined) fields.address = address;
    if (notes !== undefined) fields.notes = notes;

    // Claim orphaned bot-created clients
    const existing = await Client.findById(req.params.id);
    if (existing && !existing.user_id) {
      fields.user_id = req.user.id;
    }

    const client = await Client.update(req.params.id, fields);
    if (!client) return res.status(404).json({ error: 'Client not found' });

    // Link any existing messages for this phone to the client
    await backfillMessagesClientId(client.id, client.phone);

    // Sync name into case titles (format: "CaseType — ClientName")
    if (name && existing && existing.name !== name) {
      await pool.query(
        `UPDATE cases SET title = regexp_replace(title, ' — .*$', ' — ' || $1) WHERE client_id = $2 AND title LIKE '%—%'`,
        [name, req.params.id]
      ).catch(err => console.error('Sync case titles error:', err));
    }

    res.json({ client });
  } catch (err) {
    console.error('Update client error:', err);
    res.status(500).json({ error: 'Failed to update client' });
  }
});

router.delete('/:id', async (req, res) => {
  try {
    const deleted = await Client.delete(req.params.id);
    if (!deleted) return res.status(404).json({ error: 'Client not found' });
    res.json({ message: 'Client deleted' });
  } catch (err) {
    console.error('Delete client error:', err);
    res.status(500).json({ error: 'Failed to delete client' });
  }
});

// Admin-only: assign a client to a digitador/auxiliar (null/empty = unassign)
router.post('/:id/assign', requireRole('admin'), async (req, res) => {
  try {
    const { user_id } = req.body;
    const isUnassign = user_id === undefined || user_id === null || user_id === '';
    const targetUserId = isUnassign ? null : parseInt(user_id, 10);

    if (!isUnassign && Number.isNaN(targetUserId)) {
      return res.status(400).json({ error: 'user_id must be a number' });
    }

    let assignedToUser = null;
    if (!isUnassign) {
      // Verify target user exists and is not admin (admins don't need assignment)
      const { rows: userRows } = await pool.query(
        'SELECT id, role, username, name FROM users WHERE id = $1',
        [targetUserId]
      );
      if (userRows.length === 0) {
        return res.status(404).json({ error: 'Target user not found' });
      }
      assignedToUser = userRows[0];
    }

    const client = await Client.update(req.params.id, { assigned_to: targetUserId });
    if (!client) return res.status(404).json({ error: 'Client not found' });
    await syncDuplicatePhones(client, targetUserId);

    // Make sure messages for this phone know about the client so assignment shows up in chats
    await backfillMessagesClientId(client.id, client.phone);

    // Notify the employee that a chat was assigned to them
    if (!isUnassign && assignedToUser) {
      await notifyAssignment(client, assignedToUser);
    }
    // Chat asignado: el bot se calla y corre el reloj de 20 minutos
    await safeLog(() => (isUnassign ? chatUnassigned(client.phone) : chatAssigned(client.phone, targetUserId)));

    console.log(`[Clients] Client ${req.params.id} ${isUnassign ? 'unassigned' : `assigned to user ${targetUserId} (${assignedToUser.username})`} by ${req.user.username}`);
    await safeLog(() => logClientAssignment(req, client, isUnassign ? null : assignedToUser));
    res.json({ client, assigned_to_user: assignedToUser });
  } catch (err) {
    console.error('Assign client error:', err);
    res.status(500).json({ error: 'Failed to assign client' });
  }
});

// Admin-only: assign (or create-and-assign) a client by phone number.
// Used when a chat has no client_id yet, e.g. bot is paused and the client
// was never registered by the intake flow.
router.post('/assign-by-phone', requireRole('admin'), async (req, res) => {
  try {
    const { phone, user_id } = req.body;
    if (!phone) {
      return res.status(400).json({ error: 'phone is required' });
    }

    const cleanPhone = String(phone).replace(/\D/g, '');
    const isUnassign = user_id === undefined || user_id === null || user_id === '';
    const targetUserId = isUnassign ? null : parseInt(user_id, 10);

    if (!isUnassign && Number.isNaN(targetUserId)) {
      return res.status(400).json({ error: 'user_id must be a number' });
    }

    let assignedToUser = null;
    if (!isUnassign) {
      const { rows: userRows } = await pool.query(
        'SELECT id, role, username, name FROM users WHERE id = $1',
        [targetUserId]
      );
      if (userRows.length === 0) {
        return res.status(404).json({ error: 'Target user not found' });
      }
      assignedToUser = userRows[0];
    }

    // Find or create client
    let client = await Client.findByPhone(cleanPhone);
    if (!client) {
      // Try to reuse the best known name from messages
      const { rows: nameRows } = await pool.query(
        `SELECT push_name FROM messages
         WHERE phone = $1 AND push_name IS NOT NULL AND push_name <> ''
         ORDER BY created_at DESC LIMIT 1`,
        [cleanPhone]
      );
      const displayName = nameRows[0]?.push_name || `Cliente ${cleanPhone}`;
      client = await Client.create({
        name: displayName,
        phone: cleanPhone,
        userId: req.user.id,
        source: 'whatsapp',
      });
      console.log(`[Clients] Auto-created client #${client.id} for ${cleanPhone}`);
    }

    client = await Client.update(client.id, { assigned_to: targetUserId });
    await syncDuplicatePhones(client, targetUserId);
    await backfillMessagesClientId(client.id, client.phone);

    // Notify the employee that a chat was assigned to them
    if (!isUnassign && assignedToUser) {
      await notifyAssignment(client, assignedToUser);
    }
    // Chat asignado: el bot se calla y corre el reloj de 20 minutos
    await safeLog(() => (isUnassign ? chatUnassigned(client.phone) : chatAssigned(client.phone, targetUserId)));

    console.log(`[Clients] Client ${client.id} (${client.phone}) ${isUnassign ? 'unassigned' : `assigned to user ${targetUserId} (${assignedToUser?.username})`} by ${req.user.username}`);
    await safeLog(() => logClientAssignment(req, client, isUnassign ? null : assignedToUser));
    res.json({ client, assigned_to_user: assignedToUser });
  } catch (err) {
    console.error('Assign by phone error:', err);
    res.status(500).json({ error: 'Failed to assign client' });
  }
});

// Get detailed client information
router.get('/:id/detail', async (req, res) => {
  try {
    const ClientDetail = require('../models/ClientDetail');
    const detail = await ClientDetail.getFullClientData(req.params.id);
    if (!detail) {
      return res.status(404).json({ error: 'Client not found' });
    }
    res.json(detail);
  } catch (err) {
    console.error('Get client detail error:', err);
    res.status(500).json({ error: 'Failed to get client detail' });
  }
});

// Get cases by type for a client
router.get('/:id/cases-summary', async (req, res) => {
  try {
    const ClientDetail = require('../models/ClientDetail');
    const summary = await ClientDetail.getCasesByType(req.params.id);
    res.json({ cases_by_type: summary });
  } catch (err) {
    console.error('Get cases summary error:', err);
    res.status(500).json({ error: 'Failed to get cases summary' });
  }
});

// Get media for a client
router.get('/:id/media', async (req, res) => {
  try {
    const { rows } = await pool.query(
      'SELECT * FROM client_media WHERE client_id = $1 ORDER BY created_at DESC',
      [req.params.id]
    );
    res.json({ media: rows });
  } catch (err) {
    console.error('Get client media error:', err);
    res.status(500).json({ error: 'Failed to get client media' });
  }
});

// Assign client to an employee (admin only)
router.put('/:id/assign', requireRole('admin'), async (req, res) => {
  try {
    const { user_id, notes } = req.body;
    const clientId = req.params.id;

    const client = await Client.findById(clientId);
    if (!client) return res.status(404).json({ error: 'Client not found' });

    const previousUserId = client.assigned_to;

    const updated = await Client.update(clientId, { assigned_to: user_id || null });

    await pool.query(
      `INSERT INTO client_assignment_history (client_id, from_user_id, to_user_id, assigned_by, notes)
       VALUES ($1, $2, $3, $4, $5)`,
      [clientId, previousUserId, user_id || null, req.user.id, notes || null]
    );

    await backfillMessagesClientId(updated.id, updated.phone);

    // Notify the employee that a chat was assigned to them
    if (user_id) {
      const { rows: targetRows } = await pool.query('SELECT id, username, name FROM users WHERE id = $1', [user_id]);
      if (targetRows[0]) await notifyAssignment(updated, targetRows[0]);
    }

    await safeLog(async () => {
      const newAssignee = user_id
        ? (await pool.query('SELECT id, username, name FROM users WHERE id = $1', [user_id])).rows[0] || null
        : null;
      await logClientAssignment(req, updated, newAssignee);
    });
    console.log(`[Clients] Client #${clientId} assigned to user ${user_id} by ${req.user.username}`);
    res.json({ client: updated, message: 'Client assigned successfully' });
  } catch (err) {
    console.error('Assign client error:', err);
    res.status(500).json({ error: 'Failed to assign client' });
  }
});

module.exports = router;
