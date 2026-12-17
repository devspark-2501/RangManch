import mongoose from "mongoose";

const CategoryLimitSchema = new mongoose.Schema(
  {
    category: {
      type: String,
      required: true,
      trim: true,
    },
    maxSlots: {
      type: Number,
      required: true,
      min: 1,
    },
  },
  { _id: false }
);

const ExhibitionSchema = new mongoose.Schema(
  {
    title: {
      type: String,
      required: true,
      trim: true,
    },

    location: {
      type: String,
      required: true,
      trim: true,
    },

    date: {
      type: String,
      required: true,
    },

    time: {
      type: String,
      required: true,
    },

    description: {
      type: String,
      default: "",
    },

    image: {
      type: String,
      default: "",
    },

    // Stall Charges
    entryCost: {
      type: Number,
      required: true,
      default: 0,
    },

    extraTableCost: {
      type: Number,
      required: true,
      default: 0,
    },

    // Optional 2-table combo offer. Defaults keep old exhibitions unchanged.
    twoTableComboEnabled: {
      type: Boolean,
      default: false,
    },

    twoTableComboPrice: {
      type: Number,
      default: 0,
    },

    status: {
      type: String,
      enum: ["open", "coming-soon", "expired"],
      default: "coming-soon",
    },

    gallery: {
      type: [String],
      default: [],
    },

    // Per-exhibition vendor categories and their stall slot limits.
    categoryLimits: {
      type: [CategoryLimitSchema],
      default: [],
    },
  },
  {
    timestamps: true,
  }
);

ExhibitionSchema.index({ createdAt: -1 });

export default mongoose.models.Exhibition ||
  mongoose.model("Exhibition", ExhibitionSchema);