/**
 * The FoxPassport mark (white fox on a black circle, 88x88 PNG, 3 KB) sent
 * inside the email as an inline image, so it shows without a public address
 * (api#570): an image on FRONTEND_URL is unreachable from an inbox while that
 * is localhost, and the shared logo is white-on-transparent, made for a dark
 * header. Made from the web app's public/foxonlylogo.png.
 */
export const LOGO_CID = "foxpassport-logo";

const LOGO_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAFgAAABYCAMAAABGS8AGAAADAFBMVEVMaXEAAAARERMRERQAAAAR" +
  "ERMAAAAAAAAQEBMRERQRERMQEBIRERQRERMLCyIQEBMQEBMQEBQPDxIQEBQSEhIAAAAODhUQEBAR" +
  "ERMQEBMRERQRERMQEBMPDxYRERQQEBMQEBMRERERERMAAAASEhQPDxQPDxMRERMQEBMQEBQQEBQQ" +
  "EBQQEBQQEBMRERQRERMQEBQRERMRERMRERQQEBMRERQQEBQQEBQRERMQEBQRERQQEBQRERMQEBMR" +
  "ERQQEBMPDxQQEBMQEBISEhQRERQQEBQQEBQQEBUQEBIRERT////+/v4TExYSEhX+/f37+/sUFBf8" +
  "/Pz6+vpJSUr6+voQEBP9/Pv8+/oZGRseHSAWFRj///7//v/9/vwVFRf5+fhMS0339/Y3Nzj+/v1J" +
  "SEkfHyHp6ejz8/Hs6+lXVldVVFWurKzy8vClpaR1dXVPTk/6+vhUU1QYFxqMi4uysK86OTsXFxn1" +
  "9PQ0MzUnJiju7ey/vb36+/vw8PB3dnbg396Dg4NKSkv+/vyOjIz///1nZ2gmJSfy8fCjoqLj4+AT" +
  "ExU/PkBra2vZ2NaTkpHDwcFNTU4UExYtLS8iIiW8vLvV1dPb29peXV5zcnP3+PdRUVHm5eYwMDLK" +
  "ysisq6uIh4avrqz8+/1fXl/8+/lmZWVHR0mop6Y1NDXAvr4SERQhICO7u7suLjHMzMm3trbc3Nun" +
  "paXU09J4d3fb2tjIyMZQT1ErKy4pKCr5+PccGx1aWVt+fn6KiYnNzMw9PT5DQ0Tk5OJvbm62tbQk" +
  "JCZjY2TU09C/v77k5ONZWFmBgIB8e3zOzs7+///d3Nzv7+7+/PyGhYT7+/xCQUL29vXGxcSQj5CW" +
  "lJRFQ0QqKiyrqqq5uLeenZ3v7u6Zl5e8u7lwb3AcHB3e3t2dnZukpKHX1tU8Oz16eXjQz87R0dBc" +
  "W1vT0tKZmJihn6BqaWf5+/n5+fZBQUL7/Pnn5+WQkI/FxMLs7Orn5ua6urhNTU+VlZP9/Pzm5eP7" +
  "/fvKyMi0tLVgYGG6RrR0AAAASXRSTlMAA3f7Bt8CAcP++V7t3Qdbxi1SiSgFIx7B4u6BqiHw250q" +
  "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" +
  "xgnvd3PqdaqVdvjwAAAAAElFTkSuQmCC";

/** The attachment that makes <img src="cid:foxpassport-logo"> show. */
export const logoAttachment = () => ({
  filename: "foxpassport.png",
  content: Buffer.from(LOGO_PNG_BASE64, "base64"),
  contentType: "image/png",
  cid: LOGO_CID,
});
