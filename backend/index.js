const express = require("express");
const cors = require("cors");
const crypto = require("crypto");
const { createClient } = require("@supabase/supabase-js");
require("dotenv").config();
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");

const app = express();

app.use(cors());
app.use(express.json());

const supabaseUrl = process.env.SUPABASE_URL;
const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
const supabase = createClient(supabaseUrl, supabaseServiceKey);

// Store pending seeds per userId so concurrent users do not overwrite each other
const pendingSeeds = new Map();

app.get("/", (req, res) => {
  res.send("Dice Game Server is running with Supabase!");
});

app.post("/signup", async (req, res) => {
  try {
    const { name, email, password } = req.body;

    if (!name || !email || !password) {
      return res.status(400).json({ message: "Name, email, and password are required" });
    }

    const { data: existingUser } = await supabase
      .from("profiles")
      .select("id")
      .eq("email", email)
      .maybeSingle();

    if (existingUser) {
      return res.status(400).json({ message: "Email already exists" });
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    const { error: insertError } = await supabase
      .from("profiles")
      .insert([{ name, email, password: hashedPassword, balance: 1000 }]);

    if (insertError) {
      console.error("Signup insert error:", insertError);
      return res.status(500).json({ message: "Error signing up" });
    }

    res.status(201).json({ message: "Signup successful!" });
  } catch (error) {
    console.error("Signup error:", error);
    res.status(500).json({ message: "Error signing up" });
  }
});

app.post("/login", async (req, res) => {
  try {
    const { email, password } = req.body;

    const { data: player, error } = await supabase
      .from("profiles")
      .select("*")
      .eq("email", email)
      .maybeSingle();

    if (error || !player) {
      return res.status(400).json({ message: "Invalid email or password" });
    }

    const isMatch = await bcrypt.compare(password, player.password);
    if (!isMatch) {
      return res.status(400).json({ message: "Invalid email or password" });
    }

    const token = jwt.sign({ id: player.id }, process.env.JWT_SECRET, { expiresIn: "1h" });

    res.json({ message: "Login successful", token });
  } catch (error) {
    console.error("Login error:", error);
    res.status(500).json({ message: "Error logging in" });
  }
});

app.get("/user_details", async (req, res) => {
  try {
    const token = req.header("Authorization")?.replace("Bearer ", "");
    if (!token) return res.status(401).json({ message: "Unauthorized" });

    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    const userId = decoded.id;

    const { data: user, error } = await supabase
      .from("profiles")
      .select("name, balance")
      .eq("id", userId)
      .single();

    if (error || !user) return res.status(404).json({ message: "User not found" });

    res.json({ name: user.name, balance: Number(user.balance) });
  } catch (error) {
    console.error("User details error:", error);
    res.status(401).json({ message: "Invalid or expired token" });
  }
});

app.get("/get-server-seed-hash", (req, res) => {
  try {
    const token = req.header("Authorization")?.replace("Bearer ", "");
    if (!token) return res.status(401).json({ error: "Unauthorized" });

    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    const userId = decoded.id;

    const seed = crypto.randomBytes(32).toString("hex");
    const hash = crypto.createHash("sha256").update(seed).digest("hex");

    pendingSeeds.set(userId, { seed, hash });

    res.json({ server_seed_hash: hash });
  } catch (error) {
    console.error("Error generating server seed:", error);
    res.status(401).json({ error: "Unauthorized or seed generation failed" });
  }
});

app.post("/roll-dice", async (req, res) => {
  const { bet_amount, client_seed } = req.body;
  const token = req.header("Authorization")?.replace("Bearer ", "");

  if (!token) return res.status(401).json({ error: "Unauthorized" });

  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    const userId = decoded.id;

    const activeSeed = pendingSeeds.get(userId);
    if (!activeSeed) {
      return res.status(400).json({ error: "Request server seed hash first." });
    }

    const numericBet = Number(bet_amount);
    if (Number.isNaN(numericBet) || numericBet <= 0) {
      return res.status(400).json({ error: "Invalid bet amount." });
    }
    if (!client_seed) {
      return res.status(400).json({ error: "Client seed is required." });
    }

    const { data: player, error: fetchError } = await supabase
      .from("profiles")
      .select("balance")
      .eq("id", userId)
      .single();

    if (fetchError || !player) {
      return res.status(404).json({ error: "User not found." });
    }

    const currentBalance = Number(player.balance);
    if (numericBet > currentBalance) {
      return res.status(400).json({ error: "Insufficient balance." });
    }

    const combined = activeSeed.seed + client_seed;
    const hash = crypto.createHash("sha256").update(combined).digest("hex");
    const roll = (parseInt(hash.slice(0, 8), 16) % 6) + 1;

    let winnings = 0;
    let result = "lose";

    if (roll >= 4) {
      winnings = numericBet * 2;
      result = "win";
    }

    const netChange = winnings - numericBet;
    const computedNewBalance = currentBalance + netChange;

    const { data: updatedPlayer, error: updateError } = await supabase
      .from("profiles")
      .update({ balance: computedNewBalance })
      .eq("id", userId)
      .select("balance")
      .single();

    if (updateError || !updatedPlayer) {
      return res.status(500).json({ error: "Failed to update user balance." });
    }

    const { data: insertedLog, error: logError } = await supabase
      .from("roll_history")
      .insert([
        {
          user_id: userId,
          bet_amount: numericBet,
          client_seed,
          server_seed: activeSeed.seed,
          server_seed_hash: activeSeed.hash,
          roll,
          result,
          winnings,
        },
      ])
      .select("id")
      .single();

    if (logError) {
      console.error("Error saving roll history:", logError);
    }

    pendingSeeds.delete(userId);

    res.json({
      roll_id: insertedLog?.id ?? null,
      roll,
      result,
      winnings,
      server_seed: activeSeed.seed,
      server_seed_hash: activeSeed.hash,
      new_balance: Number(updatedPlayer.balance),
    });
  } catch (error) {
    console.error("Error rolling dice:", error);
    res.status(500).json({ error: "Server error" });
  }
});

app.get("/verify-roll/:rollId", async (req, res) => {
  try {
    const { data: roll, error } = await supabase
      .from("roll_history")
      .select("*")
      .eq("id", req.params.rollId)
      .single();

    if (error || !roll) {
      return res.status(404).json({ error: "Roll not found" });
    }

    const combined = roll.server_seed + roll.client_seed;
    const hash = crypto.createHash("sha256").update(combined).digest("hex");
    const verifiedRoll = (parseInt(hash.slice(0, 8), 16) % 6) + 1;

    res.json({
      originalRoll: roll.roll,
      verifiedRoll,
      match: verifiedRoll === roll.roll,
    });
  } catch (error) {
    console.error("Verification error:", error);
    res.status(500).json({ error: "Verification failed" });
  }
});

const PORT = process.env.PORT || 3001;
app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});