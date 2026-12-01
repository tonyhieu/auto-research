# Build-time only: cache UCI Covertype (581,012 rows, 7 long-tailed classes), since the sandbox has no network.
import gzip
import io
import os

import numpy as np
from _fetch import fetch

OUT = os.environ["OUT"]
URL = "https://archive.ics.uci.edu/ml/machine-learning-databases/covtype/covtype.data.gz"
raw = np.loadtxt(io.BytesIO(gzip.decompress(fetch(URL, "614360d0257557dd1792834a85a1cdebfadc3c4f30b011d56afee7ffb5b15771"))), delimiter=",", dtype=np.int64)
num = raw[:, :10].astype(np.float64)
X_num = ((num - num.mean(0)) / num.std(0)).astype(np.float32)
wild = raw[:, 10:14].argmax(1)
soil = raw[:, 14:54].argmax(1)
y = raw[:, 54] - 1
num_names = np.array(["elevation", "aspect", "slope", "h_dist_hydro", "v_dist_hydro", "h_dist_road", "hillshade_9am", "hillshade_noon", "hillshade_3pm", "h_dist_fire"])
class_names = np.array(["spruce_fir", "lodgepole_pine", "ponderosa_pine", "cottonwood_willow", "aspen", "douglas_fir", "krummholz"])
np.savez_compressed(f"{OUT}/covtype.npz", X_num=X_num, wild=wild, soil=soil, y=y, num_names=num_names, class_names=class_names)
print(X_num.shape, np.bincount(y), np.bincount(wild))
