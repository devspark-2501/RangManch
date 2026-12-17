// app/api/gallery/route.js
import { connectDB } from "@/lib/mongodb";
import Exhibition from "@/models/Exhibition";
import { applyEffectiveStatus } from "@/lib/exhibitionStatus";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export async function GET() {
  await connectDB();

  const exhibitions = await Exhibition.find().select("-gallery").lean();

  const sortedExhibitions = [...exhibitions].sort((a, b) => {
    const timeA = a.createdAt ? new Date(a.createdAt).getTime() : 0;
    const timeB = b.createdAt ? new Date(b.createdAt).getTime() : 0;
    return timeB - timeA;
  });

  const serialized = sortedExhibitions.map((ex) => ({
    ...ex,
    _id: ex._id.toString(),
    createdAt: ex.createdAt ? new Date(ex.createdAt).toISOString() : null,
    updatedAt: ex.updatedAt ? new Date(ex.updatedAt).toISOString() : null,
  }));

  return Response.json(applyEffectiveStatus(serialized));
}