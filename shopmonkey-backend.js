// Shopmonkey + Email Notification Backend (with timeouts)
const express = require('express');
const cors = require('cors');
const nodemailer = require('nodemailer');
const app = express();

app.use(cors());
app.use(express.json());

const SHOPMONKEY_API_KEY = process.env.SHOPMONKEY_API_KEY;
const NOTIFY_EMAIL = process.env.NOTIFY_EMAIL;
const SMTP_USER = process.env.SMTP_USER;
const SMTP_PASS = process.env.SMTP_PASS;

if (!SHOPMONKEY_API_KEY) {
  console.error('ERROR: SHOPMONKEY_API_KEY is required');
  process.exit(1);
}

let transporter = null;
if (SMTP_USER && SMTP_PASS) {
  transporter = nodemailer.createTransport({
    service: 'gmail',
    auth: { user: SMTP_USER, pass: SMTP_PASS },
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 10000
  });
}

app.get('/', (req, res) => {
  res.json({ status: 'ok', message: 'Booking server is running' });
});

app.post('/api/booking', async (req, res) => {
  const { service, name, phone, vehicle, notes, date, time, type } = req.body;
  console.log('Received booking:', { service, name, phone, date, time });

  if (!service || !name || !phone || !date || !time) {
    return res.status(400).json({ error: 'Missing required fields' });
  }

  let start;
  try {
    start = new Date(`${date} ${time}`);
    if (isNaN(start.getTime())) throw new Error('Invalid date');
  } catch (e) {
    return res.status(400).json({ error: 'Invalid date or time' });
  }
  const end = new Date(start.getTime() + 60 * 60 * 1000);

  const appointment = {
    name: `${service} - ${name}`,
    startDate: start.toISOString(),
    endDate: end.toISOString(),
    note: `Phone: ${phone}\nVehicle: ${vehicle || 'N/A'}\nType: ${type || 'Drop-off'}\nNotes: ${notes || 'None'}`,
    color: 'blue'
  };

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 20000);

    const smRes = await fetch('https://api.shopmonkey.cloud/v3/appointment', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${SHOPMONKEY_API_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(appointment),
      signal: controller.signal
    });
    clearTimeout(timeout);

    const smData = await smRes.json();
    if (!smRes.ok) {
      console.error('Shopmonkey error:', JSON.stringify(smData));
      return res.status(500).json({ error: 'Failed to create appointment', details: smData });
    }

    // Email in background (don't wait)
    if (transporter && NOTIFY_EMAIL) {
      transporter.sendMail({
        from: SMTP_USER,
        to: NOTIFY_EMAIL,
        subject: `New Appointment: ${service} - ${name}`,
        text: `New online appointment:\n\nService: ${service}\nName: ${name}\nPhone: ${phone}\nVehicle: ${vehicle || 'N/A'}\nDate: ${date}\nTime: ${time}\nType: ${type || 'Drop-off'}\nNotes: ${notes || 'None'}\n\nShopmonkey ID: ${smData.data?.id || 'created'}`
      }).catch(err => console.error('Email failed:', err.message));
    }

    res.json({ success: true, appointmentId: smData.data?.id });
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
