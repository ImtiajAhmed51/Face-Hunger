import { FaceDataset } from "../components/FaceDataset";
import { ReviewPage } from "../components/review/ReviewPage";

/** Face dataset tab: export aligned, labelled face crops for training a face model. */
export function Dataset() {
  return (
    <ReviewPage title="Face dataset">
      <p className="photos-summary muted">
        Aligned 112 × 112 face crops, one folder per person, ready for training a face model. Your photos and videos are never changed.
      </p>
      <FaceDataset />
    </ReviewPage>
  );
}
