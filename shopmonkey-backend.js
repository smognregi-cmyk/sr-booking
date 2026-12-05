// Shopmonkey + Resend Email Notification Backend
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

app.get('/', (req, res) => {
  res.json({ status: 'ok', message: 'Booking server is running' });
});

// Helper: get Pacific Time offset in ms for a given UTC date
function getPacificOffset(utcDate) {
  const pacific = new Date(utcDate.toLocaleString('en-US', { timeZone: 'America/Los_Angeles' }));
  return utcDate.getTime() - pacific.getTime();
}

app.post('/api/booking', async (req, res) => {
  const { service, name, phone, vehicle, notes, date, time, type } = req.body;
  console.log('Received booking:', { service, name, phone, date, time });

  if (!service || !name || !phone || !date || !time) {
    return res.status(400).json({ error: 'Missing required fields' });
  }

  // Parse time as Pacific Time (America/Los_Angeles)
  let start;
  try {
    const [timePart, period] = time.split(' ');
    let [hours, minutes] = timePart.split(':').map(Number);
    if (period === 'PM' && hours !== 12) hours += 12;
    if (period === 'AM' && hours === 12) hours = 0;

    const hh = String(hours).padStart(2, '0');
    const mm = String(minutes).padStart(2, '0');
    
    // Determine PST (-08:00) or PDT (-07:00)
    // Simple check: March-November is roughly PDT, else PST
    const month = parseInt(date.split('-')[1], 10);
    const offset = (month >= 3 && month <= 10) ? '-07:00' : '-08:00';
    
    // Create date with explicit Pacific offset
    start = new Date(`${date}T${hh}:${mm}:00${offset}`);
    
    if (isNaN(start.getTime())) throw new Error('Invalid date');
  } catch (e) {
    return res.status(400).json({ error: 'Invalid date or time: ' + e.message });
  }
  const end = new Date(start.getTime() + 60 * 60 * 1000);

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 25000);

    // 1. Create customer
    const [firstName, ...rest] = name.trim().split(' ');
    const lastName = rest.join(' ') || '';

    const customerRes = await fetch('https://api.shopmonkey.cloud/v3/customer', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${SHOPMONKEY_API_KEY}`,
        'Content-Type': 'application/json'
      },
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
