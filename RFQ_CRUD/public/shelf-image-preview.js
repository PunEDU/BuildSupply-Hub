const imageInput = document.getElementById('listing-image');
const preview = document.getElementById('listing-image-preview');
const previewImage = preview.querySelector('img');
const caption = preview.querySelector('figcaption');
const currentImage = previewImage.getAttribute('src');
let previewUrl;

imageInput.addEventListener('change', () => {
    const [file] = imageInput.files;
    const tooLarge = file && file.size > 5 * 1024 * 1024;
    imageInput.setCustomValidity(tooLarge ? 'Choose an image that is 5 MB or smaller.' : '');
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = file && !tooLarge ? URL.createObjectURL(file) : undefined;

    const source = previewUrl || currentImage;
    if (source) previewImage.src = source;
    else previewImage.removeAttribute('src');
    caption.textContent = previewUrl ? 'Selected image preview' : 'Current listing image';
    preview.hidden = !source;
    if (tooLarge) imageInput.reportValidity();
});
