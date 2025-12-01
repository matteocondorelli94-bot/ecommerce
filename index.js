// File: index.js (API Server con PayPal e Email)
const express = require('express');
const mongoose = require('mongoose'); 
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const { sendEmail } = require('./email');

// PayPal SDK
const { Client, Environment, LogLevel, OrdersController } = require("@paypal/paypal-server-sdk");

// Configurazione Base
const PORT = 5000; 
const MONGO_URI = process.env.MONGO_URI || process.env.mongo_uri; 
const PAYPAL_CLIENT_ID = process.env.PAYPAL_CLIENT_ID;
const PAYPAL_CLIENT_SECRET = process.env.PAYPAL_CLIENT_SECRET;

// --- 1. Schema Prodotto ---
const ProductSchema = new mongoose.Schema({
    nome: { type: String, required: true },
    prezzo: { type: Number, required: true },
    disponibilita: { type: Number, default: 0 },
    immagine_filename: { type: String, required: false },
    profumo: { type: String, required: false } 
});

// Schema Ordine con stato pagamento
const OrderSchema = new mongoose.Schema({
    orderNumber: String,
    customer: {
        name: String,
        email: String,
        address: String
    },
    items: [{
        nome: String,
        prezzo: Number,
        qty: { type: Number, default: 1 }
    }],
    total: Number,
    paymentMethod: String,
    paymentStatus: { type: String, enum: ['pending', 'confirmed', 'failed'], default: 'pending' },
    note: String,
    createdAt: { type: Date, default: Date.now },
    confirmedAt: Date
});

// Schema Newsletter e Referral
const NewsletterSchema = new mongoose.Schema({
    email: { type: String, required: true, unique: true },
    referralCode: { type: String, unique: true },
    referredBy: String,
    hasDiscount: { type: Boolean, default: false },
    createdAt: { type: Date, default: Date.now }
});

const Product = mongoose.models.Product || mongoose.model('Product', ProductSchema, 'prodotti_catalogo');
const Order = mongoose.models.Order || mongoose.model('Order', OrderSchema, 'ordini');
const Newsletter = mongoose.models.Newsletter || mongoose.model('Newsletter', NewsletterSchema, 'newsletter');

// --- 2. Configurazione App Express ---
const app = express();
app.use(cors());

app.use((req, res, next) => {
    res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
    next();
});

app.use('/images', express.static(path.join(__dirname, 'images')));
app.use(express.static(path.join(__dirname)));
app.use(express.json());

// --- 3. PayPal Setup ---
let paypalClient;
let ordersController;

if (PAYPAL_CLIENT_ID && PAYPAL_CLIENT_SECRET) {
    paypalClient = new Client({
        clientCredentialsAuthCredentials: {
            oAuthClientId: PAYPAL_CLIENT_ID,
            oAuthClientSecret: PAYPAL_CLIENT_SECRET,
        },
        timeout: 0,
        environment: process.env.NODE_ENV === "production" ? Environment.Production : Environment.Sandbox,
        logging: {
            logLevel: LogLevel.Info,
            logRequest: { logBody: true },
            logResponse: { logHeaders: true },
        },
    });
    ordersController = new OrdersController(paypalClient);
}

// --- 4. Endpoints ---
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'index.html')); 
});

app.get('/checkout', (req, res) => {
    res.sendFile(path.join(__dirname, 'checkout.html'));
});

app.get('/order-confirmation', (req, res) => {
    res.sendFile(path.join(__dirname, 'order-confirmation.html'));
});

app.get('/privacy-policy', (req, res) => {
    res.sendFile(path.join(__dirname, 'privacy-policy.html'));
});

app.get('/terms', (req, res) => {
    res.sendFile(path.join(__dirname, 'terms.html'));
});

app.get('/admin', (req, res) => {
    res.sendFile(path.join(__dirname, 'admin.html'));
});

app.get('/api/products', async (req, res) => {
    try {
        const products = await Product.find({});
        res.status(200).json(products); 
    } catch (error) {
        res.status(500).json({ error: 'Errore nel recuperare prodotti' });
    }
});

// Decrementa inventario quando aggiungi al carrello
app.post('/api/reserve-items', async (req, res) => {
    try {
        const { items } = req.body;
        
        for (let item of items) {
            await Product.updateOne(
                { _id: item.id },
                { $inc: { disponibilita: -item.qty } }
            );
        }
        
        res.json({ success: true });
    } catch (error) {
        console.error('Reserve error:', error);
        res.status(500).json({ error: error.message });
    }
});

// Incrementa inventario quando rimuovi dal carrello
app.post('/api/restore-items', async (req, res) => {
    try {
        const { items } = req.body;
        
        for (let item of items) {
            await Product.updateOne(
                { _id: item.id },
                { $inc: { disponibilita: item.qty } }
            );
        }
        
        res.json({ success: true });
    } catch (error) {
        console.error('Restore error:', error);
        res.status(500).json({ error: error.message });
    }
});

// Aggiorna immagini prodotti con mapping per nome
app.post('/api/update-product-images', async (req, res) => {
    try {
        const imageMapping = {
            "Candela Aurora Boreale": "aurora_boreale.jpg",
            "Candela Notte d'Oriente": "notte_oriente.jpg",
            "Candela Brezza Marina": "brezza_marina.jpg",
            "Candela Tramonto Toscano": "tramonto_toscano.jpg",
            "Candela Bosco Incantato": "bosco_incantato.jpg",
            "Candela Dolce Inverno": "dolce_inverno.jpg",
            "Candela Sogno d'Estate": "sogno_destate.jpg",
            "Candela Luna Piena": "luna_piena.jpg",
            "Candela Giardino Segreto": "giardino_segreto.jpg",
            "Candela Fuoco e Passione": "fuoco_passione.jpg"
        };
        
        const products = await Product.find({});
        let updated = 0;
        
        for (let product of products) {
            const imageName = imageMapping[product.nome];
            if (imageName) {
                await Product.updateOne(
                    { _id: product._id },
                    { immagine_filename: imageName }
                );
                updated++;
            }
        }
        
        res.json({ success: true, updated: updated, total: products.length });
    } catch (error) {
        console.error('Update images error:', error);
        res.status(500).json({ error: error.message });
    }
});

// PayPal Order Creation
app.post('/api/paypal/create-order', async (req, res) => {
    if (!ordersController) {
        return res.status(500).json({ error: 'PayPal non configurato' });
    }

    try {
        const { amount, currency, orderNumber } = req.body;
        
        const collect = {
            body: {
                intent: "CAPTURE",
                purchaseUnits: [{
                    amount: {
                        currencyCode: currency,
                        value: amount,
                    },
                    custom_id: orderNumber,
                }],
                return_url: `${process.env.REPLIT_DOMAIN ? 'https://' + process.env.REPLIT_DOMAIN : 'http://localhost:5000'}/order-confirmation`,
                cancel_url: `${process.env.REPLIT_DOMAIN ? 'https://' + process.env.REPLIT_DOMAIN : 'http://localhost:5000'}/checkout`,
            },
            prefer: "return=minimal",
        };

        const { body } = await ordersController.createOrder(collect);
        const jsonResponse = JSON.parse(String(body));
        res.status(200).json(jsonResponse);
    } catch (error) {
        console.error('PayPal error:', error);
        res.status(500).json({ error: 'Errore creazione ordine PayPal' });
    }
});

// PayPal Capture Order (conferma pagamento)
app.post('/api/paypal/capture-order', async (req, res) => {
    if (!ordersController) {
        return res.status(500).json({ error: 'PayPal non configurato' });
    }

    try {
        const { orderID } = req.body;
        
        const collect = {
            id: orderID,
            prefer: "return=minimal",
        };

        const { body } = await ordersController.captureOrder(collect);
        const jsonResponse = JSON.parse(String(body));
        
        // Estrai l'orderNumber dalla risposta PayPal
        const customId = jsonResponse.purchase_units?.[0]?.custom_id;
        
        if (customId) {
            // Aggiorna lo stato dell'ordine
            const order = await Order.findOne({ orderNumber: customId });
            if (order) {
                order.paymentStatus = 'confirmed';
                order.confirmedAt = new Date();
                await order.save();
                
                // Invia email di conferma al cliente
                await sendEmail({
                    to: order.customer.email,
                    subject: `Pagamento Confermato - ${customId}`,
                    html: `
                        <h2>✅ Pagamento Confermato!</h2>
                        <p>Ciao ${order.customer.name},</p>
                        <p>Il tuo pagamento PayPal di <strong>€${order.total.toFixed(2)}</strong> è stato confermato.</p>
                        <p>Il tuo ordine è ora in preparazione per la spedizione.</p>
                        <p><strong>Numero Ordine:</strong> ${customId}</p>
                        <p>Grazie per aver scelto LucePura! ✨</p>
                    `,
                    text: `Pagamento confermato per ordine ${customId}`
                });
                
                // Email al proprietario
                await sendEmail({
                    to: 'matteocondorelli94@gmail.com',
                    subject: `PAGAMENTO CONFERMATO - ${customId}`,
                    html: `
                        <h2>✅ Pagamento PayPal Ricevuto!</h2>
                        <p><strong>Cliente:</strong> ${order.customer.name}</p>
                        <p><strong>Email:</strong> ${order.customer.email}</p>
                        <p><strong>Importo:</strong> €${order.total.toFixed(2)}</p>
                        <p><strong>Numero Ordine:</strong> ${customId}</p>
                        <p><strong>Metodo:</strong> PayPal</p>
                        <p><strong>Status:</strong> CONFERMATO</p>
                    `,
                    text: `Pagamento PayPal confermato: ${order.total.toFixed(2)}€ per ordine ${customId}`
                });
            }
        }
        
        res.status(200).json(jsonResponse);
    } catch (error) {
        console.error('PayPal capture error:', error);
        res.status(500).json({ error: 'Errore nel catturare ordine PayPal' });
    }
});

// Process Order (Bonifico o PayPal)
app.post('/api/order', async (req, res) => {
    try {
        const { customer, items, total, paymentMethod, note } = req.body;
        
        if (!customer.email || !customer.name) {
            return res.status(400).json({ error: 'Dati cliente incompleti' });
        }

        const orderNumber = `ORD-${Date.now()}`;
        
        const order = new Order({
            orderNumber,
            customer,
            items,
            total,
            paymentMethod,
            note
        });

        await order.save();

        // Decrementa inventario
        for (let item of items) {
            await Product.updateOne(
                { _id: item.id },
                { $inc: { disponibilita: -item.qty } }
            );
        }

        // Invia email all'utente
        const itemsHtml = items.map(i => `<li>${i.nome} x${i.qty || 1} - €${(i.prezzo * (i.qty || 1)).toFixed(2)}</li>`).join('');
        
        const paymentStatusText = paymentMethod === 'bonifico' ? 
            '<p style="color: #f39c12; font-weight: bold;">⏳ Status: IN ATTESA DI PAGAMENTO - Completa il bonifico per confermarlo</p>' : 
            '<p style="color: #27ae60; font-weight: bold;">✅ Status: PAGAMENTO VERIFICATO - Ordine in preparazione</p>';

        const emailContent = `
            <h2>Grazie per il tuo ordine!</h2>
            <p>Ciao ${customer.name},</p>
            <p>Il tuo ordine è stato ricevuto. Ecco i dettagli:</p>
            <h3>Numero Ordine: ${orderNumber}</h3>
            <ul>${itemsHtml}</ul>
            <h3>Totale: €${total.toFixed(2)}</h3>
            <p><strong>Metodo di Pagamento:</strong> ${paymentMethod === 'bonifico' ? 'Bonifico Bancario' : 'PayPal'}</p>
            ${paymentStatusText}
            ${paymentMethod === 'bonifico' ? `
                <p><strong>IBAN:</strong> IT60 X054 2811 1010 0000 0123 456</p>
                <p><strong>Intestatario:</strong> Candele Artigianali</p>
                <p><strong>Causale:</strong> ${orderNumber}</p>
            ` : ''}
            <p><strong>Indirizzo di consegna:</strong> ${customer.address}</p>
        `;

        await sendEmail({
            to: customer.email,
            subject: `Ordine Confermato - ${orderNumber}`,
            html: emailContent,
            text: `Ordine ${orderNumber} ricevuto. Totale: €${total.toFixed(2)}`
        });

        // Invia email al proprietario
        await sendEmail({
            to: 'matteocondorelli94@gmail.com',
            subject: `Nuovo Ordine - ${orderNumber}`,
            html: `
                <h2>Nuovo Ordine Ricevuto</h2>
                <p><strong>Cliente:</strong> ${customer.name}</p>
                <p><strong>Email:</strong> ${customer.email}</p>
                <p><strong>Indirizzo:</strong> ${customer.address}</p>
                <h3>Articoli:</h3>
                <ul>${itemsHtml}</ul>
                <p><strong>Totale:</strong> €${total.toFixed(2)}</p>
                <p><strong>Pagamento:</strong> ${paymentMethod}</p>
                ${note ? `<p><strong>Note:</strong> ${note}</p>` : ''}
            `,
            text: `Nuovo ordine ${orderNumber} da ${customer.name}. Totale: €${total.toFixed(2)}`
        });

        res.json({ success: true, orderNumber });
    } catch (error) {
        console.error('Order error:', error);
        res.status(500).json({ error: error.message });
    }
});

// API: Ottieni tutti gli ordini
app.get('/api/orders', async (req, res) => {
    try {
        const orders = await Order.find({}).sort({ createdAt: -1 });
        res.status(200).json(orders);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// API: Conferma pagamento (bonifico)
app.post('/api/confirm-payment', async (req, res) => {
    try {
        const { orderNumber } = req.body;
        
        const order = await Order.findOne({ orderNumber });
        if (!order) {
            return res.status(404).json({ error: 'Ordine non trovato' });
        }

        order.paymentStatus = 'confirmed';
        order.confirmedAt = new Date();
        await order.save();

        // Invia email cliente
        await sendEmail({
            to: order.customer.email,
            subject: `Pagamento Confermato - ${orderNumber}`,
            html: `
                <h2>Pagamento Confermato!</h2>
                <p>Ciao ${order.customer.name},</p>
                <p>Abbiamo ricevuto il tuo pagamento di <strong>€${order.total.toFixed(2)}</strong>.</p>
                <p>Il tuo ordine è confermato e sarà preparato per la spedizione.</p>
                <p><strong>Numero Ordine:</strong> ${orderNumber}</p>
                <p>Grazie per aver scelto LucePura! ✨</p>
            `,
            text: `Pagamento confermato per ordine ${orderNumber}`
        });

        res.json({ success: true, message: 'Pagamento confermato' });
    } catch (error) {
        console.error('Confirm payment error:', error);
        res.status(500).json({ error: error.message });
    }
});

// --- 5. Popolare database ---
async function seedDatabase() {
    const existingProduct = await Product.findOne({ immagine_filename: { $exists: true } });
    if (existingProduct) {
        console.log(`Database già popolato.`);
        return;
    }
    
    await Product.deleteMany({});

    const imageFiles = [
        'artisan_scented_cand_bc07c2a2.jpg',
        'artisan_scented_cand_462cd5c7.jpg',
        'artisan_scented_cand_b27aaff9.jpg',
        'artisan_scented_cand_37da2417.jpg',
        'artisan_scented_cand_d690825d.jpg',
        'artisan_scented_cand_353f6051.jpg',
        'artisan_scented_cand_93d5f73b.jpg',
        'artisan_scented_cand_f9275e68.jpg',
        'artisan_scented_cand_cadca75e.jpg',
        'artisan_scented_cand_7faf498f.jpg'
    ];

    const candele = [
        { nome: "Candela Aurora Boreale", prezzo: 24.90, disponibilita: 15, profumo: "Lavanda e Menta", immagine_filename: "aurora_boreale.jpg" },
        { nome: "Candela Notte d'Oriente", prezzo: 32.50, disponibilita: 8, profumo: "Sandalo e Vaniglia", immagine_filename: "notte_oriente.jpg" },
        { nome: "Candela Brezza Marina", prezzo: 19.90, disponibilita: 22, profumo: "Sale Marino e Agrumi", immagine_filename: "brezza_marina.jpg" },
        { nome: "Candela Tramonto Toscano", prezzo: 28.00, disponibilita: 5, profumo: "Rosa e Fico", immagine_filename: "tramonto_toscano.jpg" },
        { nome: "Candela Bosco Incantato", prezzo: 35.90, disponibilita: 12, profumo: "Cedro e Muschio", immagine_filename: "bosco_incantato.jpg" },
        { nome: "Candela Dolce Inverno", prezzo: 22.50, disponibilita: 15, profumo: "Cannella e Arancia", immagine_filename: "dolce_inverno.jpg" },
        { nome: "Candela Sogno d'Estate", prezzo: 18.90, disponibilita: 30, profumo: "Cocco e Ananas", immagine_filename: "sogno_destate.jpg" },
        { nome: "Candela Luna Piena", prezzo: 42.00, disponibilita: 8, profumo: "Gelsomino e Ylang Ylang", immagine_filename: "luna_piena.jpg" },
        { nome: "Candela Giardino Segreto", prezzo: 26.90, disponibilita: 18, profumo: "Peonia e Fresia", immagine_filename: "giardino_segreto.jpg" },
        { nome: "Candela Fuoco e Passione", prezzo: 38.50, disponibilita: 10, profumo: "Ambra e Patchouli", immagine_filename: "fuoco_passione.jpg" }
    ];

    try {
        await Product.insertMany(candele);
        console.log('10 candele inserite!');
    } catch (error) {
        console.error('Errore inserimento:', error.message);
    }
}

// --- 5B. Endpoint Newsletter e Referral ---
app.post('/api/newsletter', async (req, res) => {
    const { email, referralCode } = req.body;
    
    if (!email || !email.includes('@')) {
        return res.status(400).json({ error: 'Email non valida' });
    }
    
    try {
        // Genera codice referral univoco
        const newReferralCode = `REF${Math.random().toString(36).substring(2, 11).toUpperCase()}`;
        
        const newsletter = new Newsletter({
            email,
            referralCode: newReferralCode,
            referredBy: referralCode || null,
            hasDiscount: false
        });
        
        await newsletter.save();
        
        // Se c'è un referralCode, aggiorna chi ha fatto la referenza
        if (referralCode) {
            await Newsletter.findOneAndUpdate(
                { referralCode },
                { hasDiscount: true }
            );
        }
        
        // Template email HTML professionale
        const emailHtml = `
        <!DOCTYPE html>
        <html lang="it">
        <head>
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <style>
                body { font-family: 'Inter', -apple-system, BlinkMacSystemFont, sans-serif; background: #f5f5f5; margin: 0; padding: 20px; }
                .container { max-width: 600px; margin: 0 auto; background: white; border-radius: 12px; overflow: hidden; box-shadow: 0 10px 40px rgba(0,0,0,0.1); }
                .header { background: linear-gradient(135deg, #1B5557 0%, #0E9FA3 100%); padding: 40px 30px; text-align: center; }
                .logo { font-family: 'Cormorant Garamond', serif; font-size: 2.5em; font-weight: 700; background: linear-gradient(135deg, #FFFFFF 0%, #F0F0F0 50%, #FFFFFF 100%); -webkit-background-clip: text; -webkit-text-fill-color: transparent; background-clip: text; margin: 0; letter-spacing: 2px; }
                .tagline { color: rgba(255,248,240,0.9); font-size: 0.95em; font-style: italic; letter-spacing: 1px; margin: 8px 0 0 0; }
                .content { padding: 40px 30px; }
                .welcome { font-size: 1.2em; color: #1B5557; margin: 0 0 20px 0; }
                .description { color: #555; font-size: 0.95em; line-height: 1.8; margin: 20px 0; }
                .discount-box { background: linear-gradient(135deg, rgba(14,159,163,0.1) 0%, rgba(0,188,196,0.05) 100%); border: 2px solid #00BCC4; border-radius: 8px; padding: 25px; text-align: center; margin: 30px 0; }
                .discount-label { color: #0E9FA3; font-weight: 600; font-size: 0.9em; margin-bottom: 12px; }
                .discount-code { font-family: 'Courier New', monospace; font-size: 1.8em; font-weight: 700; color: #1B5557; letter-spacing: 2px; background: #f0f8f9; padding: 15px; border-radius: 6px; }
                .referral-info { background: #f5f5f5; border-left: 4px solid var(--primary-gold); padding: 20px; border-radius: 4px; margin: 25px 0; font-size: 0.9em; color: #666; }
                .referral-info strong { color: #1B5557; }
                .benefit { margin: 15px 0; padding: 12px; background: white; border-left: 3px solid #00BCC4; }
                .benefit-title { color: #0E9FA3; font-weight: 600; }
                .benefit-text { color: #666; font-size: 0.9em; margin-top: 5px; }
                .footer { background: #f9f9f9; padding: 25px 30px; text-align: center; border-top: 1px solid #eee; font-size: 0.85em; color: #999; }
                .footer-link { color: #0E9FA3; text-decoration: none; }
                .divider { height: 1px; background: #eee; margin: 20px 0; }
            </style>
        </head>
        <body>
            <div class="container">
                <div class="header">
                    <div class="logo">🕯️ LucePura</div>
                    <div class="tagline">Candele Artigianali in Cera di Soia</div>
                </div>
                
                <div class="content">
                    <h2 class="welcome">Benvenuto in LucePura! 🌟</h2>
                    
                    <p class="description">Grazie per esserti iscritto alla nostra newsletter esclusiva! D'ora in poi riceverai in anteprima tutte le <strong>nuove uscite</strong> e le <strong>limited edition</strong> delle nostre candele artigianali.</p>
                    
                    <div class="divider"></div>
                    
                    <div class="discount-box">
                        <div class="discount-label">✨ IL TUO CODICE SCONTO ESCLUSIVO ✨</div>
                        <div class="discount-code">${newReferralCode}</div>
                        <p style="margin: 15px 0 0 0; color: #0E9FA3; font-weight: 600; font-size: 0.9em;">15% di sconto sul secondo articolo</p>
                    </div>
                    
                    <div class="referral-info">
                        <p style="margin-top: 0;"><strong>🎁 Invita i tuoi amici e ricevi un bonus:</strong></p>
                        <p>Condividi il tuo codice referral con gli amici. Quando loro si iscrivono usando il tuo codice, riceverete <strong>ENTRAMBI il 15% di sconto sul secondo articolo</strong> al prossimo acquisto!</p>
                    </div>
                    
                    <div style="margin: 25px 0;">
                        <p style="color: #1B5557; font-weight: 600; margin-bottom: 12px;">Come funziona:</p>
                        <div class="benefit">
                            <div class="benefit-title">1. Ricevi il tuo codice</div>
                            <div class="benefit-text">È nel riquadro sopra - usalo per il tuo prossimo acquisto</div>
                        </div>
                        <div class="benefit">
                            <div class="benefit-title">2. Condividi con gli amici</div>
                            <div class="benefit-text">Invia il codice ai tuoi amici interessati alle candele artigianali</div>
                        </div>
                        <div class="benefit">
                            <div class="benefit-title">3. Ricevete lo sconto</div>
                            <div class="benefit-text">Tu e il tuo amico avrete 15% di sconto sul secondo articolo</div>
                        </div>
                    </div>
                    
                    <p class="description" style="margin-top: 30px;">Non vediamo l'ora di condividere con te le meraviglie del nostro mondo di candele lussuose. Scopri la nostra collezione esclusiva e lasciati avvolgere dalla magia della luce.</p>
                    
                    <p style="color: #0E9FA3; font-weight: 600; margin-top: 30px;">Con stima,<br><strong>LucePura Team</strong> 🕯️</p>
                </div>
                
                <div class="footer">
                    <p style="margin: 0 0 10px 0;">LucePura - Candele Artigianali in Cera di Soia</p>
                    <p style="margin: 10px 0;">📧 matteocondorelli94@gmail.com | 📞 +39 123 456 789</p>
                    <p style="margin: 10px 0 0 0; color: #ccc;">© 2025 LucePura. Tutti i diritti riservati.</p>
                </div>
            </div>
        </body>
        </html>
        `;
        
        // Invia email HTML di benvenuto
        await sendEmail({
            to: email,
            subject: '✨ Benvenuto in LucePura - Iscrizione Newsletter Confermata',
            html: emailHtml,
            text: `Benvenuto in LucePura!\n\nGrazie per esserti iscritto! Il tuo codice referral è: ${newReferralCode}\n\nUsalo per ricevere il 15% di sconto sul secondo articolo!\n\nCordiali saluti,\nLucePura Team`
        });
        
        res.json({ success: true, referralCode: newReferralCode });
    } catch (error) {
        if (error.code === 11000) {
            return res.status(400).json({ error: 'Email già iscritta' });
        }
        res.status(500).json({ error: error.message });
    }
});

// --- 6. Avvio ---
async function startServer() {
    if (!MONGO_URI) {
        console.error('ATTENZIONE: MONGO_URI non configurato.');
    } else {
        try {
            await mongoose.connect(MONGO_URI);
            console.log('Connesso a MongoDB!');
            await seedDatabase();
        } catch (error) {
            console.error('Errore MongoDB:', error.message);
        }
    }
    
    app.listen(PORT, '0.0.0.0', () => {
        console.log(`Server attivo su porta ${PORT}`);
        if (!PAYPAL_CLIENT_ID || !PAYPAL_CLIENT_SECRET) {
            console.warn('Attenzione: PAYPAL_CLIENT_ID o PAYPAL_CLIENT_SECRET non configurati');
        }
    });
}

startServer();
