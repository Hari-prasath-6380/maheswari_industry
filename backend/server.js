const express = require("express");
const path = require("path");
const cors = require("cors");
const compression = require("compression");
const bcrypt = require("bcryptjs");
const multer = require("multer");
const sharp = require("sharp");
const { connectDB } = require("./db");
const User = require("./models/User");
const Image = require("./models/Image");
const Product = require("./models/Product");
const Message = require("./models/Message");
const Order = require("./models/Order");
require("dotenv").config();

// ============================================================
// 📱 WHATSAPP INTEGRATION — Optional, graceful fallback
// ============================================================
let sendOrderNotification = async () => {};
try {
  const whatsapp = require("./whatsapp");
  sendOrderNotification = whatsapp.sendOrderNotification || sendOrderNotification;
  console.log("✅ WhatsApp module loaded");
} catch (e) {
  console.log("ℹ️ WhatsApp module not loaded (optional)");
}
// ============================================================

const app = express();

// Enable gzip compression
app.use(compression());

app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// Cache control headers for static assets
const staticOptions = {
  maxAge: '7d',
  setHeaders: (res, path) => {
    if (path.endsWith('.css') || path.endsWith('.js')) {
      res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
    } else if (path.endsWith('.jpg') || path.endsWith('.png') || path.endsWith('.webp')) {
      res.setHeader('Cache-Control', 'public, max-age=2592000');
    } else {
      res.setHeader('Cache-Control', 'public, max-age=86400');
    }
  }
};

// In-memory cache for products and metadata
let cachedProducts = null;
let cachedCategories = null;

// Optimized image formatting with sharp compression
async function formatProductImage(imgBuffer) {
  if (!imgBuffer) return null;
  try {
    // Check if it's already a base64 string or URL
    if (typeof imgBuffer === 'string') return imgBuffer;
    
    const buffer = Buffer.isBuffer(imgBuffer) ? imgBuffer : Buffer.from(imgBuffer);
    
    // Compress with sharp - resize to max 800px width, convert to webp
    const compressed = await sharp(buffer)
      .resize(800, 800, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 70 })
      .toBuffer();
    
    return compressed.toString("base64");
  } catch (e) {
    return null;
  }
}

async function refreshProductCache() {
  try {
    const Product = require("./models/Product");
    const products = await Product.find();
    
    // Process images in parallel with sharp compression
    const processedProducts = await Promise.all(products.map(async (p) => ({
      ...p._doc,
      id: p._id,
      img: await formatProductImage(p.img)
    })));
    
    cachedProducts = processedProducts;

    // Refresh categories cache
    const catSet = new Set();
    cachedProducts.forEach(p => {
      if (p.category) catSet.add(p.category);
    });
    cachedCategories = Array.from(catSet).sort();

    console.log("Cache refreshed: Products and Categories");
  } catch (err) {
    console.error("Error refreshing cache:", err);
  }
}

async function cleanupLighting() {
  try {
    const Product = require("./models/Product");
    const result = await Product.deleteMany({ category: { $regex: /^lighting$/i } });
    if (result.deletedCount > 0) {
      console.log(`Cleanup: Deleted ${result.deletedCount} products from 'Lighting' category`);
      await refreshProductCache();
    }
  } catch (err) {
    console.error("Error cleaning up 'Lighting' category:", err);
  }
}

// Manual Cache Refresh
app.get("/refresh-cache", async (req, res) => {
  await refreshProductCache();
  res.json({ message: "Cache refreshed successfully", productsCount: cachedProducts?.length || 0 });
});

// Serve static files from the frontend directory with caching
app.use('/css', express.static(path.join(__dirname, '../frontend/css'), staticOptions));
app.use('/js', express.static(path.join(__dirname, '../frontend/js'), staticOptions));
app.use('/img', express.static(path.join(__dirname, '../frontend/img'), staticOptions));
app.use(express.static(path.join(__dirname, '../frontend'), staticOptions));

// Serve index.html at root
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "../frontend/index.html"), {
    headers: { 'Cache-Control': 'public, max-age=3600' }
  });
});

// For admin and other root html files
app.get("/admin", (req, res) => {
  res.sendFile(path.join(__dirname, "../frontend/admin.html"), {
    headers: { 'Cache-Control': 'public, max-age=3600' }
  });
});

// Connect to Database
connectDB().then(async () => {
  await cleanupLighting();
  await refreshProductCache();
});

const upload = multer({ limits: { fileSize: 10 * 1024 * 1024 } }); // 10MB max

// Register
app.post("/register", async (req, res) => {
  try {
    const { name, email, password, role } = req.body;

    // Check if user already exists
    const userExists = await User.findOne({ email });
    if (userExists) {
      return res.status(400).json({ message: "User already exists" });
    }

    const hashedPassword = bcrypt.hashSync(password, 10);
    const user = new User({
      name,
      email,
      password: hashedPassword,
      role: role || "user"
    });

    await user.save();
    res.json({ message: "Registered Successfully" });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Login
app.post("/login", async (req, res) => {
  try {
    const { email, password } = req.body;
    const user = await User.findOne({ email });

    if (!user) {
      return res.status(401).json({ status: "fail", message: "Invalid email or password" });
    }

    if (bcrypt.compareSync(password, user.password)) {
      res.json({
        status: "success",
        role: user.role,
        user_id: user._id,
        name: user.name,
        cart: user.cart,
        wishlist: user.wishlist
      });
    } else {
      res.status(401).json({ status: "fail", message: "Invalid email or password" });
    }
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Logout (Optional server-side handling)
app.post("/logout", (req, res) => {
  res.json({ status: "success", message: "Logged out" });
});

// User specific data
app.get("/users/:id", async (req, res) => {
  try {
    const user = await User.findById(req.params.id).select("-password");
    if (!user) return res.status(404).json({ message: "User not found" });
    res.json(user);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

app.patch("/users/:id/cart", async (req, res) => {
  try {
    const { cart } = req.body;
    const user = await User.findByIdAndUpdate(req.params.id, { cart }, { returnDocument: 'after' });
    res.json(user.cart);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

app.get("/users/:id/wishlist", async (req, res) => {
  try {
    const user = await User.findById(req.params.id).populate("wishlist");
    res.json(user.wishlist);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

app.patch("/users/:id/wishlist", async (req, res) => {
  try {
    const { wishlist } = req.body;
    const user = await User.findByIdAndUpdate(req.params.id, { wishlist }, { returnDocument: 'after' });
    res.json(user.wishlist);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Order Endpoints
app.post("/orders", async (req, res) => {
  try {
    const { userId, items, totalAmount, shippingAddress, paymentMethod } = req.body;
    const order = new Order({
      userId,
      items,
      totalAmount,
      shippingAddress,
      paymentMethod
    });
    await order.save();

    // Clear user's cart in DB after successful order
    await User.findByIdAndUpdate(userId, { cart: [] });

    // ── 📱 WHATSAPP NOTIFICATION ─────────────────────────────
    try {
      const user = await User.findById(userId).select("name");
      sendOrderNotification({
        customerName: shippingAddress.fullName || (user && user.name) || "Customer",
        phone: shippingAddress.phone,
        items: items,
        totalAmount: totalAmount,
        paymentMethod: paymentMethod || "Cash on Delivery",
        shippingAddress
      });
    } catch (e) {
      console.log("WhatsApp notification skipped:", e.message);
    }
    // ─────────────────────────────────────────────────────────

    res.json({ message: "Order placed successfully", orderId: order._id });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

app.get("/orders/user/:userId", async (req, res) => {
  try {
    const orders = await Order.find({ userId: req.params.userId }).sort({ createdAt: -1 });
    res.json(orders);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

app.get("/orders", async (req, res) => {
  try {
    const orders = await Order.find().populate("userId", "name email").sort({ createdAt: -1 });
    res.json(orders);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

app.patch("/orders/:id/status", async (req, res) => {
  try {
    const { status } = req.body;
    const order = await Order.findByIdAndUpdate(req.params.id, { status }, { returnDocument: 'after' });
    res.json(order);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Upload Image - with sharp compression
app.post("/upload", upload.single("image"), async (req, res) => {
  try {
    const { user_id } = req.body;

    if (!req.file) {
      return res.status(400).json({ message: "No image uploaded" });
    }

    // Compress image before storing
    const compressed = await sharp(req.file.buffer)
      .resize(1200, 1200, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 75 })
      .toBuffer();

    const newImage = new Image({
      image: compressed,
      uploaded_by: user_id
    });

    await newImage.save();
    res.json({ message: "Image Uploaded" });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Get Images
app.get("/images", async (req, res) => {
  try {
    const images = await Image.find();
    const formattedImages = images.map(img => {
      const data = img.image;
      let base64 = null;
      if (Buffer.isBuffer(data)) base64 = data.toString("base64");
      else if (data.buffer && Buffer.isBuffer(data.buffer)) base64 = data.buffer.toString("base64");
      else {
        try { base64 = data.toString("base64"); } catch (e) { base64 = null; }
      }
      return { id: img._id, image: base64 };
    }).filter(i => i.image !== null);
    res.json(formattedImages);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Product Endpoints
app.get("/products", async (req, res) => {
  try {
    if (!cachedProducts) {
      await refreshProductCache();
    }
    res.json(cachedProducts || []);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Get single product by ID
app.get("/products/:id", async (req, res) => {
  try {
    const product = await Product.findById(req.params.id);
    if (!product) {
      return res.status(404).json({ message: "Product not found" });
    }
    const formatted = {
      ...product._doc,
      id: product._id,
      img: await formatProductImage(product.img)
    };
    res.json(formatted);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Get all unique categories
app.get("/categories", async (req, res) => {
  try {
    if (!cachedCategories) {
      await refreshProductCache();
    }
    res.json(cachedCategories || []);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Get subcategories by category
app.get("/subcategories/:category?", async (req, res) => {
  try {
    const categoryName = req.params.category;
    if (!categoryName) return res.json([]); 
    
    if (!cachedProducts) await refreshProductCache();
    const targetCat = categoryName.toLowerCase();
    const subcats = new Set();
    cachedProducts.forEach(p => {
      if (p.category && p.category.toLowerCase() === targetCat && p.subcategory) {
        subcats.add(p.subcategory);
      }
    });
    res.json(Array.from(subcats).sort());
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

app.delete("/images/:id", async (req, res) => {
  try {
    await Image.findByIdAndDelete(req.params.id);
    res.json({ message: "Image deleted" });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

app.post("/products", upload.single("image"), async (req, res) => {
  try {
    const { title, category, subcategory, price, desc, originalPrice } = req.body;
    if (!req.file) return res.status(400).json({ message: "Image is required" });

    // Compress image before storing
    const compressed = await sharp(req.file.buffer)
      .resize(800, 800, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 70 })
      .toBuffer();

    const newProduct = new Product({
      title,
      category,
      subcategory,
      price: Number(price),
      originalPrice: Number(originalPrice || 0),
      desc: desc || title,
      img: compressed,
      imgType: 'image/webp'
    });

    await newProduct.save();
    await refreshProductCache();
    res.json({ message: "Product added successfully", product_id: newProduct._id });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

app.patch("/products/:id", upload.single("image"), async (req, res) => {
  try {
    const { title, category, subcategory, price, desc, originalPrice, status } = req.body;
    const updateData = {
      title,
      category,
      subcategory,
      price: Number(price),
      originalPrice: Number(originalPrice || 0),
      desc: desc || title,
      status: status || 'In-stock'
    };

    if (req.file) {
      // Compress image before updating
      const compressed = await sharp(req.file.buffer)
        .resize(800, 800, { fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 70 })
        .toBuffer();
      updateData.img = compressed;
      updateData.imgType = 'image/webp';
    }

    const updatedProduct = await Product.findByIdAndUpdate(req.params.id, updateData, { returnDocument: 'after' });
    await refreshProductCache();
    res.json({ message: "Product updated successfully", product: updatedProduct });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

app.delete("/products/:id", async (req, res) => {
  try {
    await Product.findByIdAndDelete(req.params.id);
    await refreshProductCache();
    res.json({ message: "Product deleted" });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Rate a product
app.post("/products/:id/rate", async (req, res) => {
  try {
    const { rating } = req.body;
    if (!rating || rating < 1 || rating > 5) {
      return res.status(400).json({ message: "Invalid rating value. Must be between 1 and 5." });
    }

    const product = await Product.findById(req.params.id);
    if (!product) {
      return res.status(404).json({ message: "Product not found" });
    }

    // Calculate new average rating
    const currentRating = product.rating || 0;
    const currentReviews = product.reviews || 0;

    const newReviews = currentReviews + 1;
    const newRating = ((currentRating * currentReviews) + Number(rating)) / newReviews;

    product.rating = Number(newRating.toFixed(1));
    product.reviews = newReviews;

    await product.save();
    await refreshProductCache();

    res.json({
      message: "Rating submitted successfully",
      rating: product.rating,
      reviews: product.reviews
    });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Message Endpoints
app.get("/messages", async (req, res) => {
  try {
    const messages = await Message.find().sort({ createdAt: -1 });
    res.json(messages);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

app.post("/messages", async (req, res) => {
  try {
    const message = new Message(req.body);
    await message.save();
    res.json({ message: "Message sent", id: message._id });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

app.patch("/messages/:id", async (req, res) => {
  try {
    const updated = await Message.findByIdAndUpdate(req.params.id, req.body, { returnDocument: 'after' });
    res.json(updated);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

app.delete("/messages/:id", async (req, res) => {
  try {
    await Message.findByIdAndDelete(req.params.id);
    res.json({ message: "Message deleted" });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// User Endpoints (Admin only)
app.get("/users", async (req, res) => {
  try {
    const users = await User.find({}, "-password"); // Exclude password
    res.json(users);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

const PORT = process.env.PORT || 5000;
app.listen(PORT, () => console.log(`Server running on port ${PORT}`));