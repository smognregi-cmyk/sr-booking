// Shopmonkey + Resend Email Notification Backend
// Updated 2026-12-29: duplicate-slot check (one car per 30 minutes),
// phone/vehicle validation, availability endpoint.
const express = require('express');
const cors = require('cors');
const { Resend } = require('resend');
const app = express();

app.use(cors());
app.use(express.json());

const SHOPMONKEY_API_KEY = process.env.SHOPMONKEY_API_KEY;
const RESEND_API_KEY = process.env.RESEND_API_KEY;
const NOTIFY_EMAIL = process.env.NOTIFY_EMAIL || 'smognregi@gmail.com';

if (!SHOPMONKEY_API_KEY) {
  console.error('ERROR: SHOPMONKEY_API_KEY is required');
  process.exit(1);
}

const resend = RESEND_API_KEY ? new Resend(RESEND_API_KEY) : null;
const SM_HEADERS = {
  'Authorization': `Bearer ${SHOPMONKEY_API_KEY}`,
  'Content-Type': 'application/json'
};

app.get('/', (req, res) => {
  res.json({ status: 'ok', message: 'Booking server is running' });
});

// Parse a booking date ("YYYY-MM-DD") + time ("8:00 AM") as Pacific Time.
function parsePacific(date, time) {
  const [timePart, period] = String(time).split(' ');
  let [hours, minutes] = timePart.split(':').map(Number);
  if (period === 'PM' && hours !== 12) hours += 12;
  if (period === 'AM' && hours === 12) hours = 0;
  if (!Number.isInteger(hours) || !Number.isInteger(minutes) ||
      hours < 0 || hours > 23 || minutes < 0 || minutes > 59) {
    throw new Error('Invalid time');
  }
  const hh = String(hours).padStart(2, '0');
  const mm = String(minutes).padStart(2, '0');
  // March-October is roughly PDT (-07:00), else PST (-08:00)
  const month = parseInt(String(date).split('-')[1], 10);
  const offset = (month >= 3 && month <= 10) ? '-07:00' : '-08:00';
  const start = new Date(`${date}T${hh}:${mm}:00${offset}`);
  if (isNaN(start.getTime())) throw new Error('Invalid date');
  return start;
}

// Fetch recent Shopmonkey appointments. The list is in creation order
// (oldest first) and capped at 100 per page, so read the total first and
// then pull the last few pages, where current/future bookings live.
async function fetchRecentAppointments(signal) {
  const first = await fetch('https://api.shopmonkey.cloud/v3/appointment?limit=1&skip=0',
    { headers: SM_HEADERS, signal });
  if (!first.ok) throw new Error(`Shopmonkey appointment list failed: ${first.status}`);
  const total = (await first.json()).meta?.total || 0;

  const PAGE = 100, PAGES = 5; // last 500 created appointments
  const startSkip = Math.max(0, total - PAGE * PAGES);
  const requests = [];
  for (let skip = startSkip; skip < total; skip += PAGE) {
    requests.push(fetch(
      `https://api.shopmonkey.cloud/v3/appointment?limit=${PAGE}&skip=${skip}`,
      { headers: SM_HEADERS, signal }
    ).then(async r => {
      if (!r.ok) throw new Error(`Shopmonkey appointment list failed: ${r.status}`);
      return (await r.json()).data || [];
    }));
  }
  return (await Promise.all(requests)).flat();
}

function isCancelled(appt) {
  const s = String(appt.confirmationStatus || '').toLowerCase();
  return s === 'declined' || s === 'cancelled' || s === 'canceled' || !!appt.cancellationNote;
}

// One car per 30 minutes: a slot is taken if any non-cancelled appointment
// (online or booked at the shop) overlaps it.
function slotTaken(appointments, start, end) {
  return appointments.some(a => {
    if (isCancelled(a)) return false;
    const aStart = new Date(a.startDate).getTime();
    const aEnd = new Date(a.endDate).getTime();
    return aStart < end.getTime() && aEnd > start.getTime();
  });
}

// Taken slot start times (Pacific, "h:mm AM") for a date, so the form can
// disable them. Slots run 8:00 AM - 4:30 PM every 30 minutes.
app.get('/api/availability', async (req, res) => {
  const { date } = req.query;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) {
    return res.status(400).json({ error: 'date=YYYY-MM-DD required' });
  }
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 25000);
    const appointments = await fetchRecentAppointments(controller.signal);
    clearTimeout(timeout);

    const taken = [];
    for (let mins = 8 * 60; mins <= 16 * 60 + 30; mins += 30) {
      const h24 = Math.floor(mins / 60), m = mins % 60;
      const period = h24 >= 12 ? 'PM' : 'AM';
      const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
      const label = `${h12}:${String(m).padStart(2, '0')} ${period}`;
      const start = parsePacific(date, label);
      const end = new Date(start.getTime() + 30 * 60 * 1000);
      if (slotTaken(appointments, start, end)) taken.push(label);
    }
    res.json({ date, taken });
  } catch (err) {
    console.error('Availability error:', err.message);
    res.status(503).json({ error: 'Could not check availability, please try again' });
  }
});

app.post('/api/booking', async (req, res) => {
  const { service, name, phone, vehicle, notes, date, time, type } = req.body;
  console.log('Received booking:', { service, name, phone, date, time });

  if (!service || !name || !phone || !date || !time) {
    return res.status(400).json({ error: 'Missing required fields' });
  }

  // Validation (2026-12-24 fake booking: 15-digit phone, vehicle "12336")
  const digits = String(phone).replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
  if (!/^[2-9]\d{9}$/.test(digits)) {
    return res.status(400).json({ error: 'Please enter a valid 10-digit phone number' });
  }
  if (!vehicle || !/[A-Za-z]/.test(String(vehicle))) {
    return res.status(400).json({ error: 'Please enter your vehicle year, make and model' });
  }
  if (String(name).trim().length < 2) {
    return res.status(400).json({ error: 'Please enter your name' });
  }

  let start;
  try {
    start = parsePacific(date, time);
  } catch (e) {
    return res.status(400).json({ error: 'Invalid date or time: ' + e.message });
  }
  if (start.getTime() < Date.now() - 30 * 60 * 1000) {
    return res.status(400).json({ error: 'That time has already passed. Please choose another time.' });
  }
  const end = new Date(start.getTime() + 30 * 60 * 1000);

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 25000);

    // 0. Duplicate check BEFORE creating anything: one car per 30 minutes.
    // If the check itself fails, fail closed instead of double-booking.
    let appointments;
    try {
      appointments = await fetchRecentAppointments(controller.signal);
    } catch (e) {
      clearTimeout(timeout);
      console.error('Duplicate check failed:', e.message);
      return res.status(503).json({ error: 'Could not check availability, please try again in a moment' });
    }
    if (slotTaken(appointments, start, end)) {
      clearTimeout(timeout);
      return res.status(409).json({ error: 'That time is already booked. Please choose another time.' });
    }

    // 1. Create customer
    const [firstName, ...rest] = name.trim().split(' ');
    const lastName = rest.join(' ') || '';

    const customerRes = await fetch('https://api.shopmonkey.cloud/v3/customer', {
      method: 'POST',
      headers: SM_HEADERS,
      body: JSON.stringify({
        customerType: 'Customer',
        firstName: firstName,
        lastName: lastName,
        note: `Phone: ${phone}\nVehicle: ${vehicle || 'N/A'}`
      }),
      signal: controller.signal
    });

    const customerData = await customerRes.json();
    const customerId = customerData.data?.id;
    console.log('Customer created:', customerId || 'failed');

    // 2. Create appointment (link customer if created)
    const appointment = {
      name: `${service} - ${name}`,
      startDate: start.toISOString(),
      endDate: end.toISOString(),
      note: `Phone: ${phone}\nVehicle: ${vehicle || 'N/A'}\nType: ${type || 'Drop-off'}\nNotes: ${notes || 'None'}`,
      color: 'blue'
    };
    if (customerId) appointment.customerId = customerId;

    const smRes = await fetch('https://api.shopmonkey.cloud/v3/appointment', {
      method: 'POST',
      headers: SM_HEADERS,
      body: JSON.stringify(appointment),
      signal: controller.signal
    });
    clearTimeout(timeout);

    const smData = await smRes.json();
    if (!smRes.ok) {
      console.error('Shopmonkey error:', JSON.stringify(smData));
      return res.status(500).json({ error: 'Failed to create appointment', details: smData });
    }

    // Send email via Resend (non-blocking)
    if (resend && NOTIFY_EMAIL) {
      resend.emails.send({
        from: 'S&R Booking <onboarding@resend.dev>',
        to: [NOTIFY_EMAIL],
        subject: `New Appointment: ${service} - ${name}`,
        text: `New online appointment:\n\nService: ${service}\nName: ${name}\nPhone: ${phone}\nVehicle: ${vehicle || 'N/A'}\nDate: ${date}\nTime: ${time}\nType: ${type || 'Drop-off'}\nNotes: ${notes || 'None'}\n\nCustomer ID: ${customerId || 'N/A'}\nAppointment ID: ${smData.data?.id || 'created'}`
      }).then(() => console.log('Email sent'))
        .catch(err => console.error('Email failed:', err.message));
    }

    res.json({
      success: true,
      appointmentId: smData.data?.id,
      customerId: customerId || null
    });
  } catch (err) {
    console.error('Error:', err.message);
    if (err.name === 'AbortError') {
      return res.status(504).json({ error: 'Shopmonkey request timed out' });
    }
    res.status(500).json({ error: 'Server error', message: err.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Booking server running on port ${PORT}`);
});
