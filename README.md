# InstaPay Track 🚀
### Instagram Creator Onboarding & Multi-Reel Payout Verification System

Ek simple aur complete web application jo Instagram outreach team aur finance/manager ke beech multi-reel workflow aur payment coordination ko seamless banata hai.

---

## 🌟 Naya Multi-Reel Workflow Kaise Kaam Karta Hai

### 1. Step 1: Creator Onboarding (`+ New Creator`)
* **Ek Creator Sirf Ek Baar Add Hoga** (Duplicate Insta Handle strictly blocked).
* Form me aayega:
  - **Creator Instagram Handle** (e.g. `@travel_rohit`)
  - **Creator Name & Contact Phone / WhatsApp** (e.g. `+91 98765 43210` - 1-click WhatsApp chat link)
  - **Fixed Deal Rate Per Reel (₹)** (Kitni payment me baat fix hui, e.g. `₹2,500/reel`)
  - **Creator UPI ID & Default QR Code** (jo manager scan karke pay karega)
  - **Outreach Staff Name** (kisne add kiya) aur deal notes

### 2. Step 2: Adding Multiple Reels (`+ Add Reel`)
* Ek creator ke sath aap multiple reels (1, 2, 5, 10...) bana sakte hain:
  - Creator choose karein (dropdown se ya Creator ke card par direct **`+ Add Reel`** button se).
  - Reel link aur views count daalein.
  - Payable amount automatically creator ke fixed rate se auto-fill ho jata hai.
  - **Har nayi reel add hote hi status automatically `PENDING` show hoga!**

### 3. Step 3: Manager Payout & Tick Verification
* **Manager Dashboard View**:
  - Saari reels list hoti hain (Reel #1, Reel #2...).
  - Manager **"View QR / Pay"** click karega toh creator ka QR code aur UPI samne aayega.
  - GPay/PhonePe/Paytm se scan karke pay karega.
  - Manager **Tick / Mark as Paid** karega (optional UTR reference number daal kar).
  - Status turant green **`PAYMENT DONE`** me badal jata hai aur payment time record ho jata hai.

---

## 🏃‍♂️ Kaise Run Karein
1. Folder me jayein:
   ```bash
   cd C:\Users\HP\.gemini\antigravity\scratch\insta-payout-manager
   ```
2. Double click karein:
   `run.bat` (ya command chalayein: `node server.js`)
3. Browser me open karein:
   **http://localhost:3000**
